package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"qqfarm-bot/internal/levelup"
)

func bundleFixture(t *testing.T) *Admin {
	t.Helper()
	dir := t.TempDir()
	cfg := LoadConfig(dir)
	f := cfg.Get()
	f.Enabled = false
	f.Panels = []Panel{{Label: "test", BaseURL: "https://farm.test", Token: "secret-token", AuthMode: "token"}}
	if err := cfg.Set(f); err != nil {
		t.Fatal(err)
	}
	b := newBridge(cfg, newFakeIPC(t, "X"), dir)
	t.Cleanup(b.StopTimers)
	return newAdmin(cfg, b, dir)
}
func TestBundleRestorePreservesCredentialsAndRouting(t *testing.T) {
	a := bundleFixture(t)
	before := a.currentBundle()
	portable := redactBundle(before)
	encoded, _ := json.Marshal(portable)
	if strings.Contains(string(encoded), "secret-token") {
		t.Fatal("credential export")
	}
	portable.Remarks = map[string]string{"10001": "new"}
	portable.Routing = Routing{Groups: map[string][]string{"group": {"https://farm.test"}}, Accounts: map[string]AccountPolicy{"10001:0": {Group: "group"}}}
	next, err := prepareBundle(portable, before)
	if err != nil {
		t.Fatal(err)
	}
	if err = a.restoreBundle(before, next); err != nil {
		t.Fatal(err)
	}
	if a.cfg.Get().Panels[0].Token != "secret-token" || loadRemarks(a.dataDir)["10001"] != "new" || a.bridge.ops.Routing().Accounts["10001:0"].Group != "group" {
		t.Fatal("restore lost data")
	}
	if _, err = os.Stat(filepath.Join(a.dataDir, "settings-restore.pending.json")); !os.IsNotExist(err) {
		t.Fatal("unfinished journal", err)
	}
}
func TestBundleRejectsInvalidRoutingBeforeWrites(t *testing.T) {
	a := bundleFixture(t)
	before := a.currentBundle()
	b := redactBundle(before)
	b.Routing = Routing{Accounts: map[string]AccountPolicy{}, Groups: map[string][]string{"bad": {"https://missing.test"}}}
	if _, err := prepareBundle(b, before); err == nil {
		t.Fatal("invalid route accepted")
	}
	if fingerprint(before) != fingerprint(a.currentBundle()) {
		t.Fatal("validation changed state")
	}
}
func TestBundlePreviewRejectsStaleRestore(t *testing.T) {
	a := bundleFixture(t)
	req := bundleRequest{Bundle: redactBundle(a.currentBundle()), Expected: "stale"}
	req.Fingerprint = fingerprint(req.Bundle)
	raw, _ := json.Marshal(req)
	rec := httptest.NewRecorder()
	a.handler(rec, httptest.NewRequest("POST", "/api/backup/restore", strings.NewReader(string(raw))))
	if rec.Code != 409 {
		t.Fatal(rec.Code, rec.Body.String())
	}
}

func TestLegacyAlertSettingsDiscardedDuringBundleRestore(t *testing.T) {
	a := bundleFixture(t)
	portable, _ := json.Marshal(redactBundle(a.currentBundle()))
	var legacy map[string]any
	if err := json.Unmarshal(portable, &legacy); err != nil {
		t.Fatal(err)
	}
	farm := legacy["farm"].(map[string]any)
	farm["webhook"], farm["alertFails"] = "https://notify.test/retired-secret", 1
	farm["repairMinutes"] = 45
	request := map[string]any{"bundle": legacy}
	post := func(route string) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(request)
		response := httptest.NewRecorder()
		a.handler(response, httptest.NewRequest("POST", route, strings.NewReader(string(raw))))
		return response
	}
	preview := post("/api/backup/preview")
	if preview.Code != 200 {
		t.Fatal(preview.Code, preview.Body.String())
	}
	var confirmation map[string]any
	if err := json.Unmarshal(preview.Body.Bytes(), &confirmation); err != nil {
		t.Fatal(err)
	}
	request["expected"], request["fingerprint"] = confirmation["expected"], confirmation["fingerprint"]
	if response := post("/api/backup/restore"); response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	if got := a.cfg.Get(); got.RepairMinutes != 45 || got.Panels[0].Token != "secret-token" {
		t.Fatal("legacy backup did not preserve supported settings and credentials")
	}
	exported, _ := json.Marshal(a.currentBundle())
	for _, removed := range []string{"webhook", "alertFails", "retired-secret"} {
		if strings.Contains(string(exported), removed) || strings.Contains(preview.Body.String(), removed) {
			t.Fatal("retired alert configuration retained or disclosed")
		}
	}
	farm["unsupportedSetting"] = true
	if response := post("/api/backup/preview"); response.Code != 400 {
		t.Fatal("unrecognized settings must still be rejected", response.Code)
	}
}
func TestRecoveryRollsBackOnlySettingsAndKeepsTasks(t *testing.T) {
	a := bundleFixture(t)
	before := a.currentBundle()
	raw, _ := json.Marshal(bundleJournal{Before: before})
	if err := writePrivateFile(filepath.Join(a.dataDir, "settings-restore.pending.json"), raw); err != nil {
		t.Fatal(err)
	}
	raw = []byte(`{"routing":{"accounts":{},"groups":{}},"daily":{"today":{"success":4}},"tasks":[{"id":"keep"}]}`)
	if err := writePrivateFile(filepath.Join(a.dataDir, "operations.json"), raw); err != nil {
		t.Fatal(err)
	}
	if err := recoverSettingsRestore(a.dataDir); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(a.dataDir, "operations.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(got), "keep") || !strings.Contains(string(got), "today") {
		t.Fatal("recovery erased runtime state")
	}
}
func TestFarmConfigurationAndRoutingRejectStaleWrites(t *testing.T) {
	a := bundleFixture(t)
	old := farmFingerprint(a.cfg.Get())
	f := a.cfg.Get()
	f.StaleHours++
	if err := a.cfg.Set(f); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]any{"farm": map[string]any{"staleHours": 24}, "expectedRevision": old})
	rec := httptest.NewRecorder()
	a.handler(rec, httptest.NewRequest("POST", "/api/config", strings.NewReader(string(raw))))
	if rec.Code != 409 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	old = fingerprint(a.bridge.ops.Routing())
	next := Routing{Accounts: map[string]AccountPolicy{}, Groups: map[string][]string{"new": {}}}
	if err := a.bridge.ops.SetRouting(next); err != nil {
		t.Fatal(err)
	}
	if err := a.bridge.ops.SetRoutingIfUnchanged(next, old); err != errConfigChanged {
		t.Fatal("stale route accepted", err)
	}
}

func TestBundleIncludesLevelSettingsAndRollsBackFailedWrite(t *testing.T) {
	a := bundleFixture(t)
	dir := filepath.Join(a.dataDir, "levelup")
	store, err := levelup.OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	c := levelup.Config{SessionMinutes: 15, QuickLogin: true, DataDir: dir}
	engine := levelup.NewEngine(t.Context(), nil, store, c)
	a.levelup = &levelupService{engine: engine, admin: levelup.NewAdminWeb(engine, filepath.Join(dir, "config.json"))}
	if err = engine.SaveConfig(a.levelup.admin.ConfigPath, c); err != nil {
		t.Fatal(err)
	}
	before := a.currentBundle()
	portable := redactBundle(before)
	portable.Levelup.SessionMinutes = 10
	portable.Levelup.TaskAliases = map[string]string{"签到": "日常"}
	portable.Remarks = map[string]string{"10001": "已恢复"}
	next, err := prepareBundle(portable, before)
	if err != nil {
		t.Fatal(err)
	}
	if err = a.restoreBundle(before, next); err != nil {
		t.Fatal(err)
	}
	if got := engine.CurrentConfig(); got.SessionMinutes != 10 || got.TaskAliases["签到"] != "日常" || got.DataDir != dir {
		t.Fatal(got)
	}
	var disk levelup.Config
	raw, err := os.ReadFile(a.levelup.admin.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, &disk); err != nil || disk.SessionMinutes != 10 {
		t.Fatal(err, disk)
	}

	before = a.currentBundle()
	invalid := redactBundle(before)
	invalid.Farm.StaleHours++
	invalid.Routing = Routing{Accounts: map[string]AccountPolicy{}, Groups: map[string][]string{"missing": {"https://missing.test"}}}
	if err = a.restoreBundle(before, invalid); err == nil || !strings.Contains(err.Error(), "已还原原设置") {
		t.Fatal("failed write did not roll back", err)
	}
	if fingerprint(before) != fingerprint(a.currentBundle()) {
		t.Fatal("rollback left partial settings")
	}
	if _, err = os.Stat(filepath.Join(a.dataDir, "settings-restore.pending.json")); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}
