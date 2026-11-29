package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBackupPreviewRedactsSecretsAndRejectsStaleConfirmation(t *testing.T) {
	t.Setenv("MENGKA_PLUGIN_ADMIN_TOKEN_FILE", "")
	t.Setenv("MENGKA_PLUGIN_ADMIN_ORIGIN", "")
	dir := t.TempDir()
	cfg := LoadConfig(dir)
	f := cfg.Get()
	f.Enabled = false
	f.Panels = []Panel{{Label: "Old", BaseURL: "http://old.test", Token: "old-sensitive-token", AuthMode: "token"}}
	f.Webhook = "https://notify.test/secret-old"
	if err := cfg.Set(f); err != nil {
		t.Fatal(err)
	}
	f = cfg.Get()
	f.Panels[0].Label = "New"
	f.Panels[0].Token = "new-sensitive-token"
	f.MaxConcurrent = 4
	f.Webhook = "https://notify.test/secret-new"
	if err := cfg.Set(f); err != nil {
		t.Fatal(err)
	}
	before := farmFingerprint(cfg.Get())
	b := newBridge(cfg, newFakeIPC(t, "X"), dir)
	a := newAdmin(cfg, b, dir)
	t.Cleanup(b.StopTimers)
	rec := httptest.NewRecorder()
	a.handler(rec, httptest.NewRequest(http.MethodGet, "/api/config/backups/preview?name=config.json.bak", nil))
	if rec.Code != 200 {
		t.Fatalf("preview %d %s", rec.Code, rec.Body.String())
	}
	for _, secret := range []string{"old-sensitive-token", "new-sensitive-token", "https://notify.test/secret-old", "https://notify.test/secret-new"} {
		if strings.Contains(rec.Body.String(), secret) {
			t.Fatal("preview disclosed a credential")
		}
	}
	if farmFingerprint(cfg.Get()) != before {
		t.Fatal("preview changed configuration")
	}
	var preview struct {
		Fingerprint        string         `json:"fingerprint"`
		CurrentFingerprint string         `json:"currentFingerprint"`
		Changes            []configChange `json:"changes"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &preview); err != nil {
		t.Fatal(err)
	}
	if len(preview.Changes) < 3 || preview.Fingerprint == "" || preview.CurrentFingerprint != before {
		t.Fatalf("incomplete preview: %+v", preview)
	}
	post := func(target, current string) int {
		body, _ := json.Marshal(map[string]string{"name": "config.json.bak", "expectedFingerprint": target, "expectedCurrentFingerprint": current})
		out := httptest.NewRecorder()
		a.handler(out, httptest.NewRequest(http.MethodPost, "/api/config/rollback", strings.NewReader(string(body))))
		return out.Code
	}
	if code := post("stale", preview.CurrentFingerprint); code != 409 {
		t.Fatalf("stale backup accepted: %d", code)
	}
	if code := post(preview.Fingerprint, "stale"); code != 409 {
		t.Fatalf("stale live configuration accepted: %d", code)
	}
	if farmFingerprint(cfg.Get()) != before {
		t.Fatal("rejected confirmation wrote configuration")
	}
	if code := post(preview.Fingerprint, preview.CurrentFingerprint); code != 200 {
		t.Fatalf("valid confirmation rejected: %d", code)
	}
	restored := cfg.Get()
	if restored.Panels[0].Token != "old-sensitive-token" || restored.Panels[0].Label != "Old" {
		t.Fatal("wrong backup restored")
	}
}

func TestBackupPreviewRejectsInvalidBackupNames(t *testing.T) {
	t.Setenv("MENGKA_PLUGIN_ADMIN_TOKEN_FILE", "")
	t.Setenv("MENGKA_PLUGIN_ADMIN_ORIGIN", "")
	b := opsTestBridge(t)
	a := newAdmin(b.cfg, b, b.dataDir)
	for _, name := range []string{"../config.json", "unknown", ""} {
		rec := httptest.NewRecorder()
		a.handler(rec, httptest.NewRequest(http.MethodGet, "/api/config/backups/preview?name="+name, nil))
		if rec.Code != 400 {
			t.Fatalf("invalid backup accepted: %q status=%d", name, rec.Code)
		}
	}
}
