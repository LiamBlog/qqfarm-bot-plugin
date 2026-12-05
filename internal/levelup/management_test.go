package levelup

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"testing"
	"time"
)

func TestRepairJournalResumesWithoutReplayAndRejectsLaterRun(t *testing.T) {
	e, api, dir := fixture(t)
	api.accounts = append(api.accounts, account(user, 1, 2, 1, "pad"))
	api.settings["selected_tasks"] = []any{"签到"}
	api.runErr = &RemoteError{Code: "TIMEOUT", Uncertain: true}
	api.statusResult = Object{"status": "running"}
	if err := e.repair(user); err != nil {
		t.Fatal(err)
	}
	e.repairJobs.Wait()
	rows := e.Store.Repairs()
	if len(rows) != 1 || rows[0].Status != "reconciling" {
		t.Fatal(rows)
	}
	store, err := OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	restarted := NewEngine(t.Context(), api, store, e.CurrentConfig())
	if err = store.ResumeRepairChecks(); err != nil {
		t.Fatal(err)
	}
	r := rows[0]
	api.statusResult = Object{"status": "completed", "started_at": time.UnixMilli(r.CreatedAt).Add(2 * time.Minute).Format(time.RFC3339Nano),
		"results": []any{Object{"task": "签到", "success": true, "status": "confirmed"}}}
	if err = restarted.ReconcileRepairs(r.ID); err != nil {
		t.Fatal(err)
	}
	if !store.Repairs()[0].Active() {
		t.Fatal("accepted a different later run")
	}
	api.statusResult["started_at"] = time.UnixMilli(r.CreatedAt).Add(time.Second).Format(time.RFC3339Nano)
	if err = restarted.ReconcileRepairs(r.ID); err != nil {
		t.Fatal(err)
	}
	if store.Repairs()[0].Status != "succeeded" || len(repairCalls(api)) != 1 {
		t.Fatal("did not settle original run without replay")
	}
	if len(store.Snapshot().PendingRepair) != 0 {
		t.Fatal("reservation not cleared")
	}
}

func TestRepairClearPreservesPendingAndSnapshotIsolation(t *testing.T) {
	e, _, _ := fixture(t)
	r, err := e.Store.beginRepair(user, 0, []string{"签到"}, "", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	copy := e.Store.Snapshot()
	v := copy.Repairs[r.ID]
	v.Tasks[0] = "changed"
	if e.Store.Repairs()[0].Tasks[0] != "签到" {
		t.Fatal("snapshot mutated live tasks")
	}
	if n, err := e.Store.ClearRepairs(); err != nil || n != 0 {
		t.Fatal(n, err)
	}
	if err = e.Store.ResolveRepair(r.ID); err == nil {
		t.Fatal("resolved while remote may still execute")
	}
}

func TestPlanSaveConflictPauseAndProtocolZero(t *testing.T) {
	e, api, _ := fixture(t)
	api.accounts = append(api.accounts, account(user, 0, 2, 1, "pad"))
	pid := int64(0)
	input := AccountPlan{QQ: user, PID: &pid}
	got, err := e.AccountPlan(input)
	if err != nil {
		t.Fatal(err)
	}
	input.Save = true
	input.Revision = Str(got["revision"])
	input.Time = "04:10"
	input.Tasks = []string{"签到"}
	input.Enabled = true
	got, err = e.AccountPlan(input)
	if err != nil {
		t.Fatal(err)
	}
	if !Bool(Obj(got["settings"])["schedule_enabled"]) {
		t.Fatal(got)
	}
	if _, err = e.AccountPlan(input); err != ErrConfigChanged {
		t.Fatal("stale plan accepted", err)
	}
	input.Revision = Str(got["revision"])
	input.Enabled = false
	if _, err = e.AccountPlan(input); err != nil {
		t.Fatal(err)
	}
	var settingsCalls []Object
	for _, c := range api.calls {
		if c.action == "level_task_management" && c.params["operation"] == "settings" {
			settingsCalls = append(settingsCalls, c.params)
		}
	}
	if len(settingsCalls) != 2 || Int(settingsCalls[1]["protocol_id"]) != 0 || Bool(settingsCalls[1]["schedule_enabled"]) {
		t.Fatal(settingsCalls)
	}
}

func TestWebRejectsStaleLevelConfiguration(t *testing.T) {
	w := webTest(t)
	w.setup(t)
	c := w.e.CurrentConfig()
	revision := ConfigRevision(c)
	c.QuickLogin = !c.QuickLogin
	if err := w.e.SaveConfig(w.path, c); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(c)
	req := httptest.NewRequest("POST", "/api/config", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-CSRF-Token", w.csrf)
	req.Header.Set("If-Match", revision)
	rec := httptest.NewRecorder()
	w.a.ServeHTTP(rec, req)
	if rec.Code != 409 {
		t.Fatal(rec.Code, rec.Body.String())
	}
}

func TestRepairJournalTerminalStateWinsOverDelayedQueries(t *testing.T) {
	e, _, _ := fixture(t)
	r, err := e.Store.beginRepair(user, 0, []string{"签到"}, "", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	completed := Object{"results": []any{Object{"task": "签到", "status": "confirmed", "success": true}}}
	if err = e.Store.settleRepair(r.ID, completed, nil); err != nil {
		t.Fatal(err)
	}
	if err = e.Store.deferRepair(r.ID); err != nil {
		t.Fatal(err)
	}
	if err = e.Store.settleRepair(r.ID, Object{}, nil); err != nil {
		t.Fatal(err)
	}
	got := e.Store.Repairs()[0]
	if got.Status != "succeeded" || got.NextCheck != 0 || len(got.Results) != 1 || got.Results[0].Status != "confirmed" {
		t.Fatal("delayed response changed settled record", got)
	}
}

func TestRepairJournalUnconfirmedResultKeepsReservation(t *testing.T) {
	for _, status := range []string{"accepted", "confirmed", ""} {
		t.Run(status, func(t *testing.T) {
			e, _, _ := fixture(t)
			r, err := e.Store.beginRepair(user, 0, []string{"签到"}, "", time.Now())
			if err != nil {
				t.Fatal(err)
			}
			if err = e.Store.settleRepair(r.ID, Object{"results": []any{Object{"task": "签到", "status": status, "success": false}}}, nil); err != nil {
				t.Fatal(err)
			}
			got := e.Store.Repairs()[0]
			if !got.Active() || got.NextCheck == 0 || got.Results[0].Status == "confirmed" {
				t.Fatal(got)
			}
			if e.Store.repairBlock(key(user, 0), "", time.Now().Add(time.Hour)) == "" {
				t.Fatal("unconfirmed repair may replay")
			}
		})
	}
}

func TestRestoreLockRejectsActiveSessionsAndReleasesLocks(t *testing.T) {
	e, _, _ := fixture(t)
	e.setFlow(user, &Session{Expires: time.Now().Add(time.Minute)})
	if unlock, err := e.LockConfigRestore(); err == nil {
		unlock()
		t.Fatal("active session allowed restore")
	}
	e.setFlow(user, nil)
	unlock, err := e.LockConfigRestore()
	if err != nil {
		t.Fatal(err)
	}
	unlock()
	_ = e.CurrentConfig()
}

func TestConflictingDuplicateResultsAreNotConfirmed(t *testing.T) {
	e, _, _ := fixture(t)
	r, err := e.Store.beginRepair(user, 0, []string{"签到"}, "", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	state := Object{"results": []any{
		Object{"task": "签到", "status": "failed", "success": false},
		Object{"task": "签到", "status": "confirmed", "success": true},
	}}
	if err = e.Store.settleRepair(r.ID, state, nil); err != nil {
		t.Fatal(err)
	}
	got := e.Store.Repairs()[0]
	if !got.Active() || got.Results[0].Status == "confirmed" {
		t.Fatal(got)
	}
}

func TestExplicitEmptyPlanSurvivesInitialization(t *testing.T) {
	e, api, _ := fixture(t)
	api.accounts = append(api.accounts, account(user, 0, 2, 1, "pad"))
	pid := int64(0)
	if err := e.Store.Update(func(st *State) error { st.Initialized[key(user, pid)] = true; return nil }); err != nil {
		t.Fatal(err)
	}
	input := AccountPlan{QQ: user, PID: &pid}
	got, err := e.AccountPlan(input)
	if err != nil {
		t.Fatal(err)
	}
	input.Save = true
	input.Revision = Str(got["revision"])
	input.Time = "04:00"
	input.Tasks = []string{}
	if _, err = e.AccountPlan(input); err != nil {
		t.Fatal(err)
	}
	before := count(api, "level_task_management")
	if err = e.initialize(user, pid); err != nil {
		t.Fatal(err)
	}
	if count(api, "level_task_management") != before || len(stringsList(api.settings["selected_tasks"])) != 0 {
		t.Fatal("initialization overwrote an explicit empty plan")
	}
}
