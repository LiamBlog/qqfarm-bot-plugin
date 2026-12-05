package levelup

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

const (
	TaskRunTimeout = 15 * time.Minute
	repairCooldown = 30 * time.Second
	maxRepairTasks = 100
	pcOnlineTask   = "电脑QQ在线"
)

var shanghai = time.FixedZone("Asia/Shanghai", 8*60*60)

func collectTasks(v any, out map[string][]Object) {
	switch value := v.(type) {
	case map[string]any:
		if title := Str(value["title"]); title != "" {
			out[title] = append(out[title], value)
		}
		for _, child := range value {
			collectTasks(child, out)
		}
	case []any:
		for _, child := range value {
			collectTasks(child, out)
		}
	}
}

func canRepairTask(rows []Object, today string) bool {
	incomplete := false
	for _, row := range rows {
		done, hasDone := row["is_done"].(bool)
		status := row["status"]
		if done || Int(status) == 1 || Bool(row["is_paid_task"]) {
			return false
		}
		switch Str(status) {
		case "1", "completed", "confirmed", "running", "pending", "unavailable", "ineligible", "skipped":
			return false
		}
		// Today's sign-in can be complete even when no reward is due.
		if date := Str(row["action_done_date"]); Bool(row["action_done"]) && (date == today || date == "") {
			return false
		}
		for _, key := range []string{"available", "can_execute", "executable", "eligible"} {
			if allowed, ok := row[key].(bool); ok && !allowed {
				return false
			}
		}
		incomplete = incomplete || hasDone || Int(status) == 0 || Str(status) == "0"
	}
	return incomplete
}

func panelMatchesAccount(payload Object, qq int64) bool {
	found := false
	for _, field := range []string{"self_id", "uin"} {
		value, exists := payload[field]
		if !exists {
			continue
		}
		if Int(value) != qq && Str(value) != strconv.FormatInt(qq, 10) {
			return false
		}
		found = true
	}
	return found
}

// Keep automatic PC execution limited to a Linux instance already linked to this QQ.
// The framework can provision one implicitly when pc_protocol_id is omitted.
func repairPCProtocol(d Directory, qq int64, settings Object, fallback *int64) (int64, bool) {
	wanted := fallback
	if id := Int(settings["pc_protocol_id"]); id >= 0 {
		wanted = &id
	}
	b, err := findConfiguredBot(d, qq, "linux", wanted)
	if err != nil || b == nil || b.NT != 1 {
		return 0, false
	}
	return b.PID, true
}

func (e *Engine) repair(qq int64) error {
	d, err := e.dir()
	if err != nil {
		return err
	}
	pad, err := findConfiguredBot(d, qq, "pad", e.Config.PadProtocolID)
	if err != nil {
		return err
	}
	if pad == nil || pad.Status != 1 || pad.NT != 1 {
		return e.reply(qq, "pad_required")
	}
	bot, err := configuredOnlineBot(d, e.Config)
	if err != nil {
		return err
	}
	templates := e.Config.ReplyTemplates
	reply := func(id string, values ...string) error {
		return sendText(e.ctx, e.API, bot, qq, renderReply(templates, id, values...))
	}
	owner := key(qq, pad.PID)
	legacyOwner := strconv.FormatInt(qq, 10)
	if block := e.Store.repairBlock(owner, legacyOwner, time.Now()); block != "" {
		return reply(block)
	}
	if err := e.initialize(qq, pad.PID); err != nil {
		return err
	}

	p := selector(qq, pad.PID)
	p["operation"] = "panel"
	p["refresh"] = true
	v, err := Call(e.API, "level_task_management", p)
	if err != nil {
		return err
	}
	panel := Obj(v)
	payload, state := Obj(panel["payload"]), Obj(panel["state"])
	if !panelMatchesAccount(payload, qq) {
		return errors.New("PANEL_IDENTITY_MISMATCH")
	}
	if Bool(panel["cached"]) {
		return reply("repair_panel_unavailable")
	}
	if Str(state["status"]) == "running" {
		return reply("repair_running")
	}
	settings, supported, selected, err := taskSettings(state)
	if err != nil {
		return err
	}
	if Bool(payload["is_freeze"]) {
		return reply("repair_frozen")
	}
	if len(selected) == 0 {
		return reply("repair_none_selected")
	}

	tasks := map[string][]Object{}
	// Recognize the documented task lists and the older panel's flat list.
	collectTasks(Obj(payload["base_info"])["base_task_list"], tasks)
	collectTasks(Obj(payload["extra_info"])["extra_task_list"], tasks)
	collectTasks(payload["tasks"], tasks)
	collectTasks(state["membership_tasks"], tasks)
	today := time.Now().In(shanghai).Format(time.DateOnly)
	batch := []string{}
	hint := ""
	run := selector(qq, pad.PID)
	run["operation"] = "run"
	for _, name := range selected {
		if !includes(supported, name) || !canRepairTask(tasks[name], today) {
			continue
		}
		if name == pcOnlineTask {
			id, ok := repairPCProtocol(d, qq, settings, e.Config.LinuxProtocolID)
			if !ok {
				hint = "\n" + e.replyText("repair_pc_hint")
				continue
			}
			run["pc_protocol_id"] = id
		}
		batch = append(batch, name)
	}
	if len(batch) == 0 {
		return reply("repair_empty", "电脑上线提示", hint)
	}
	if len(batch) > maxRepairTasks {
		return errors.New("TASK_BATCH_LIMIT")
	}
	run["tasks"] = batch
	labels := make(map[string]string, len(batch))
	for _, name := range batch {
		labels[name] = e.taskLabel(name, supported)
	}
	select {
	case e.repairSlots <- struct{}{}:
	default:
		return reply("repair_busy")
	}
	previousRunStartedAt := Str(state["started_at"])
	started := time.Now()
	block, err := e.Store.reserveRepair(owner, legacyOwner, started)
	if err != nil || block != "" {
		<-e.repairSlots
		if err != nil {
			return err
		}
		return reply(block)
	}

	record, err := e.Store.beginRepair(qq, pad.PID, batch, previousRunStartedAt, started)
	if err != nil {
		<-e.repairSlots
		_ = e.Store.finishRepair(owner, started, time.Now())
		return err
	}

	// Send the acknowledgement before starting the background run so the pending
	// window covers the full framework execution, even if the reply is slow.
	_ = reply("repair_submitted", "提交数量", strconv.Itoa(len(batch)),
		"补挂项目", repairLabels(batch, labels), "电脑上线提示", hint)
	e.repairJobs.Go(func() {
		defer func() { <-e.repairSlots }()
		requestedAt := time.Now()
		if err := e.Store.updateRepair(record.ID, func(r *RepairRecord) error {
			r.RequestedAt = requestedAt.UnixMilli()
			r.NextCheck = requestedAt.Add(TaskRunTimeout).UnixMilli()
			return nil
		}); err != nil {
			_ = reply("repair_uncertain")
			return
		}
		ctx, cancel := context.WithTimeout(e.ctx, TaskRunTimeout)
		result, err := e.API.Call(ctx, "level_task_management", run)
		cancel()
		if e.ctx.Err() != nil {
			return
		}
		state := Obj(result)
		status := Str(state["status"])
		if uncertain(err) || err == nil && status != "completed" && status != "failed" {
			// Read-only reconciliation. The run response may have been lost.
			p := selector(qq, pad.PID)
			p["operation"] = "status"
			queryCtx, cancel := context.WithTimeout(e.ctx, 20*time.Second)
			value, checkErr := e.API.Call(queryCtx, "level_task_management", p)
			cancel()
			if e.ctx.Err() != nil {
				return
			}
			state = Obj(value)
			status = Str(state["status"])
			startedAt := Str(state["started_at"])
			at, _ := time.Parse(time.RFC3339Nano, startedAt)
			terminal := status == "completed" || status == "failed"
			if checkErr != nil || !terminal || startedAt == previousRunStartedAt ||
				at.Before(requestedAt.Truncate(time.Second)) || !at.Before(requestedAt.Add(time.Minute)) || !repairResultsMatch(batch, state) {
				_ = e.Store.deferRepair(record.ID)
				_ = reply("repair_uncertain")
				return
			}
			err = nil
		}
		if err := e.Store.settleRepair(record.ID, state, err); err != nil {
			_ = reply("repair_uncertain")
			return
		}
		if err != nil {
			id, values := errorReply(err)
			_ = reply(id, values...)
			return
		}
		confirmed, unconfirmed := repairResults(batch, state)
		_ = reply("repair_result", "已确认数量", strconv.Itoa(len(confirmed)), "未确认数量", strconv.Itoa(len(unconfirmed)),
			"补挂结果", repairSummary(confirmed, unconfirmed, labels))
	})
	return nil
}

func repairResultsMatch(batch []string, state Object) bool {
	rows := Arr(state["results"])
	if len(rows) != len(batch) {
		return false
	}
	names := make(map[string]bool, len(batch))
	for _, name := range batch {
		names[name] = true
	}
	for _, value := range rows {
		name := Str(Obj(value)["task"])
		if !names[name] {
			return false
		}
		delete(names, name)
	}
	return true
}

func repairResults(batch []string, state Object) (confirmed, unconfirmed []string) {
	results := map[string]int{}
	for _, value := range Arr(state["results"]) {
		row := Obj(value)
		name := Str(row["task"])
		success, hasSuccess := row["success"].(bool)
		if Str(row["status"]) != "confirmed" || !hasSuccess || !success || results[name] < 0 {
			results[name] = -1
		} else {
			results[name] = 1
		}
	}
	for _, name := range batch {
		if results[name] == 1 {
			confirmed = append(confirmed, name)
		} else {
			unconfirmed = append(unconfirmed, name)
		}
	}
	return confirmed, unconfirmed
}

func repairLabels(tasks []string, labels map[string]string) string {
	const displayLimit = 8
	lines := make([]string, 0, min(displayLimit, len(tasks))+1)
	for _, name := range tasks[:min(displayLimit, len(tasks))] {
		lines = append(lines, labels[name])
	}
	if len(tasks) > displayLimit {
		lines = append(lines, fmt.Sprintf("另有 %d 项", len(tasks)-displayLimit))
	}
	return strings.Join(lines, "\n")
}

func repairSummary(confirmed, unconfirmed []string, labels map[string]string) string {
	rows := []string{}
	if len(confirmed) > 0 {
		rows = append(rows, "已确认\n"+repairLabels(confirmed, labels))
	}
	if len(unconfirmed) > 0 {
		rows = append(rows, "未确认\n"+repairLabels(unconfirmed, labels))
	}
	return strings.Join(rows, "\n\n")
}
