package main

import (
	"sort"
	"time"
)

func (a *Admin) unifiedTasks() []map[string]any {
	rows := []map[string]any{}
	for _, t := range a.bridge.ops.Tasks() {
		rows = append(rows, map[string]any{"id": t.ID, "self_id": t.SelfID, "protocol_id": t.ProtocolID, "nickname": t.Nickname,
			"panel": t.Panel, "panel_url": t.PanelURL, "source": t.Source, "status": t.Status, "stage": t.Stage, "attempt": t.Attempt,
			"max_attempts": t.MaxAttempts, "failovers": t.Failovers, "error": t.Error, "created_at": t.CreatedAt, "updated_at": t.UpdatedAt, "next_at": t.NextAt, "kind": "farm"})
	}
	if a.levelup != nil {
		for _, t := range a.levelup.engine.Store.Repairs() {
			status := t.Status
			stage := "等级项目执行完成"
			switch status {
			case "running":
				stage = "等级补挂执行中"
			case "reconciling":
				stage = "查询框架结果中，不重复提交"
			case "unconfirmed":
				stage = "自动查询已暂停，请人工核实"
				status = "reconciling"
			case "failed":
				stage = "部分项目未确认完成"
			case "interrupted":
				stage = "已人工核实结束"
			}
			finish := t.FinishedAt
			if finish == 0 {
				finish = time.Now().UnixMilli()
			}
			rows = append(rows, map[string]any{"id": t.ID, "self_id": t.QQ, "protocol_id": t.PID, "nickname": "等级补挂",
				"panel": "等级加速", "source": "levelup", "status": status, "stage": stage, "attempt": 1, "max_attempts": 1, "error": t.Error,
				"created_at": t.CreatedAt, "updated_at": t.UpdatedAt, "next_at": t.NextCheck, "kind": "levelup", "results": t.Results, "duration_ms": finish - t.CreatedAt})
		}
	}
	sort.Slice(rows, func(i, j int) bool { return toFloat(rows[i]["created_at"]) > toFloat(rows[j]["created_at"]) })
	return rows
}

func (a *Admin) unifiedSummary() map[string]any {
	s := a.bridge.ops.Summary()
	if a.levelup == nil {
		return s
	}
	rows := a.levelup.engine.Store.Repairs()
	var updated int64
	for _, r := range rows {
		s["total"] = int(toFloat(s["total"])) + 1
		if r.Active() {
			s["active"] = int(toFloat(s["active"])) + 1
		} else {
			s["clearable"] = int(toFloat(s["clearable"])) + 1
		}
		if r.Status == "failed" || r.Status == "interrupted" {
			s["failed"] = int(toFloat(s["failed"])) + 1
		}
		if r.UpdatedAt > updated {
			updated = r.UpdatedAt
		}
	}
	s["level_revision"] = updated
	s["level_total"] = len(rows)
	return s
}
