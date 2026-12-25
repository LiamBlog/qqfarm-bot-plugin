package levelup

import (
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestRepairUsesCurrentPlanOrderAndLinkedPC(t *testing.T) {
	e, api, _ := fixture(t)
	api.accounts = append(api.accounts, account(user, 0, 2, 1, "pad"), account(user, 2, 3, 0, "linux"))
	api.settings["selected_tasks"] = []any{pcOnlineTask, "浏览动态", "签到"}
	api.settings["pc_protocol_id"] = int64(2)
	Obj(api.taskRows[2])["is_done"] = true
	api.runResult = Object{"status": "completed", "results": []any{
		Object{"task": pcOnlineTask, "success": true, "status": "confirmed"},
		Object{"task": "浏览动态", "success": true, "status": "accepted"},
		Object{"task": "签到", "success": false, "status": "confirmed"},
	}}
	if err := e.repair(user); err != nil {
		t.Fatal(err)
	}
	e.repairJobs.Wait()
	p := lastRepair(api)
	if Int(p["protocol_id"]) != 0 || Int(p["pc_protocol_id"]) != 2 || !reflect.DeepEqual(stringsList(p["tasks"]), []string{pcOnlineTask, "浏览动态", "签到"}) {
		t.Fatalf("unexpected run parameters: %v", p)
	}
	if !strings.Contains(message(api), "1 项已确认，2 项待确认或失败") {
		t.Fatal(message(api))
	}
	if len(repairCalls(api)) != 1 || count(api, "level_task_management") != 2 {
		t.Fatal("repair should use one fresh panel and one run without a redundant status request")
	}
}

func TestRepairRejectsWrongCachedAndRunningPanel(t *testing.T) {
	for _, name := range []string{"wrong account", "cached", "running"} {
		t.Run(name, func(t *testing.T) {
			e, api, _ := fixture(t)
			api.accounts = append(api.accounts, account(user, 1, 2, 1, "pad"))
			api.settings["selected_tasks"] = []any{"签到"}
			switch name {
			case "wrong account":
				api.panelSelfID = other
			case "cached":
				api.panelCached = true
			case "running":
				api.panelState = "running"
			}
			err := e.repair(user)
			e.repairJobs.Wait()
			if (err != nil) != (name == "wrong account") || len(repairCalls(api)) != 0 {
				t.Fatalf("unexpected repair result: %v", err)
			}
		})
	}
}

func TestRepairUnknownResultIsNotReplayedAcrossRestart(t *testing.T) {
	e, api, dir := fixture(t)
	api.accounts = append(api.accounts, account(user, 1, 2, 1, "pad"))
	api.settings["selected_tasks"] = []any{"签到"}
	api.runErr = &RemoteError{Code: "TIMEOUT", Uncertain: true}
	api.statusResult = Object{"status": "completed", "started_at": time.Now().Add(-time.Hour).Format(time.RFC3339), "results": []any{
		Object{"task": "签到", "success": true, "status": "confirmed"},
	}}
	if err := e.repair(user); err != nil {
		t.Fatal(err)
	}
	e.repairJobs.Wait()
	if !strings.Contains(message(api), "未能确认") {
		t.Fatal(message(api))
	}
	store, err := OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	restarted := NewEngine(t.Context(), api, store, e.CurrentConfig())
	if err := restarted.repair(user); err != nil {
		t.Fatal(err)
	}
	restarted.repairJobs.Wait()
	if len(repairCalls(api)) != 1 || !strings.Contains(message(api), "等待确认") {
		t.Fatal("pending repair was lost on restart")
	}
}

func TestRepairUncertainReconcilesFreshExactResults(t *testing.T) {
	e, api, _ := fixture(t)
	api.accounts = append(api.accounts, account(user, 1, 2, 1, "pad"))
	api.settings["selected_tasks"] = []any{"签到"}
	api.runErr = &RemoteError{Code: "TIMEOUT", Uncertain: true}
	api.statusResult = Object{"status": "completed", "started_at": time.Now().Add(time.Second).Format(time.RFC3339), "results": []any{
		Object{"task": "签到", "success": true, "status": "confirmed"},
	}}
	if err := e.repair(user); err != nil {
		t.Fatal(err)
	}
	e.repairJobs.Wait()
	if len(repairCalls(api)) != 1 || !strings.Contains(message(api), "1 项已确认") || len(e.Store.Snapshot().PendingRepair) != 0 {
		t.Fatal("fresh status did not settle the original operation")
	}
}
