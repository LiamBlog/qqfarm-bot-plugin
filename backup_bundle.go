package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"qqfarm-bot/internal/levelup"
)

// Portable settings backup. Framework sessions and account passwords remain in
// the framework; credentials on matching farm panels are preserved on restore.
type SettingsBundle struct {
	Schema     int               `json:"schema"`
	ExportedAt int64             `json:"exported_at"`
	Farm       FarmConfig        `json:"farm"`
	Routing    Routing           `json:"routing"`
	Remarks    map[string]string `json:"remarks"`
	Levelup    *levelup.Config   `json:"levelup,omitempty"`
}
type bundleRequest struct {
	Bundle      SettingsBundle `json:"bundle"`
	Expected    string         `json:"expected"`
	Fingerprint string         `json:"fingerprint"`
}

func fingerprint(v any) string {
	raw, _ := json.Marshal(v)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func (a *Admin) currentBundle() SettingsBundle {
	b := SettingsBundle{Schema: 1, Farm: a.cfg.Get(), Routing: a.bridge.ops.Routing(), Remarks: loadRemarks(a.dataDir)}
	if a.levelup != nil {
		c := a.levelup.engine.CurrentConfig()
		b.Levelup = &c
	}
	return b
}
func redactBundle(b SettingsBundle) SettingsBundle {
	b.Farm.Panels = append([]Panel(nil), b.Farm.Panels...)
	for i := range b.Farm.Panels {
		b.Farm.Panels[i].AuthMode = b.Farm.Panels[i].mode()
		b.Farm.Panels[i].AccessCode = ""
		b.Farm.Panels[i].Password = ""
		b.Farm.Panels[i].Token = ""
	}
	b.Farm.Webhook = ""
	if b.Levelup != nil {
		c := *b.Levelup
		c.DataDir = ""
		c.WebListen = ""
		b.Levelup = &c
	}
	return b
}
func prepareBundle(b SettingsBundle, current SettingsBundle) (SettingsBundle, error) {
	if b.Schema != 1 || b.Remarks == nil || b.Routing.Accounts == nil || b.Routing.Groups == nil {
		return b, errors.New("备份版本或结构不完整")
	}
	if len(b.Farm.Panels) > 8 || len(b.Remarks) > 5000 {
		return b, errors.New("备份数量超限")
	}
	for _, p := range b.Farm.Panels {
		u, err := url.Parse(p.BaseURL)
		if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Scheme != "https" && u.Scheme != "http" {
			return b, errors.New("备份中的面板地址无效")
		}
	}
	if len(normalizePanels(b.Farm.Panels)) != len(b.Farm.Panels) {
		return b, errors.New("备份面板地址重复或为空")
	}
	for qq, v := range b.Remarks {
		n, err := strconv.ParseInt(qq, 10, 64)
		if err != nil || n < 10000 || strconv.FormatInt(n, 10) != qq || len([]rune(v)) > 500 {
			return b, errors.New("备份备注格式无效")
		}
	}
	if err := validateRouting(b.Routing, b.Farm.Panels); err != nil {
		return b, err
	}
	if b.Levelup != nil {
		if current.Levelup == nil {
			return b, errors.New("等级模块未启用，无法恢复等级设置")
		}
		if err := levelup.ValidateConfig(*b.Levelup, true); err != nil {
			return b, err
		}
		b.Levelup.DataDir = current.Levelup.DataDir
		b.Levelup.WebListen = current.Levelup.WebListen
	} else {
		b.Levelup = current.Levelup
	}
	for i, p := range b.Farm.Panels {
		// Exports exclude credentials. Never clear existing credentials accidentally.
		for _, old := range current.Farm.Panels {
			if old.BaseURL == p.BaseURL && old.mode() == p.mode() {
				if p.AccessCode == "" {
					b.Farm.Panels[i].AccessCode = old.AccessCode
				}
				if p.Token == "" {
					b.Farm.Panels[i].Token = old.Token
				}
				if p.Password == "" && p.Username == old.Username {
					b.Farm.Panels[i].Password = old.Password
				}
			}
		}
	}
	if b.Farm.Webhook == "" {
		b.Farm.Webhook = current.Farm.Webhook
	}
	b.Farm = normalizeFarm(b.Farm)
	b.ExportedAt = 0
	return b, nil
}
func bundleChanges(current, next SettingsBundle) []configChange {
	changes := previewConfigChanges(current.Farm, next.Farm)
	for _, part := range []struct {
		label         string
		before, after any
	}{
		{"账号路由与分组", current.Routing, next.Routing}, {"账号备注", current.Remarks, next.Remarks}, {"等级设置、项目简称与模板", current.Levelup, next.Levelup},
	} {
		if fingerprint(part.before) != fingerprint(part.after) {
			changes = append(changes, configChange{part.label, "当前设置", "替换为备份中的设置"})
		}
	}
	return changes
}

func (a *Admin) serveBundle(w http.ResponseWriter, r *http.Request) bool {
	if !strings.HasPrefix(r.URL.Path, "/api/backup/") {
		return false
	}
	out := func(status int, v any) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}
	fail := func(status int, err error) { out(status, map[string]any{"error": err.Error()}) }
	if r.Method == http.MethodGet && r.URL.Path == "/api/backup/export" {
		b := redactBundle(a.currentBundle())
		b.ExportedAt = time.Now().UnixMilli()
		w.Header().Set("Content-Disposition", "attachment; filename=qqfarm-settings-backup.json")
		out(200, b)
		return true
	}
	if r.Method != http.MethodPost || (r.URL.Path != "/api/backup/preview" && r.URL.Path != "/api/backup/restore") {
		fail(405, errors.New("请求方式不支持"))
		return true
	}
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		fail(403, errors.New("拒绝跨站恢复请求"))
		return true
	}
	var req bundleRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil {
		fail(400, errors.New("备份 JSON 无效或超过 2MB"))
		return true
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		fail(400, errors.New("备份包含多余内容"))
		return true
	}
	current := a.currentBundle()
	next, err := prepareBundle(req.Bundle, current)
	if err != nil {
		fail(400, err)
		return true
	}
	if r.URL.Path == "/api/backup/preview" {
		out(200, map[string]any{"expected": fingerprint(current), "fingerprint": fingerprint(req.Bundle), "changes": bundleChanges(current, next),
			"note": "保留相同面板的现有凭据；新面板需重新填写凭据。框架登录会话、运行任务和历史不在设置备份中。"})
		return true
	}
	if req.Expected == "" || req.Expected != fingerprint(current) || req.Fingerprint != fingerprint(req.Bundle) {
		fail(409, errors.New("当前设置或备份已变化，请重新预览"))
		return true
	}
	if err = a.restoreBundle(current, next); err != nil {
		status := 400
		if errors.Is(err, errConfigChanged) {
			status = 409
		}
		fail(status, err)
		return true
	}
	a.bridge.clearTokens()
	a.bridge.ops.SetConcurrency(next.Farm.MaxConcurrent)
	a.bridge.StartTimers()
	a.invalidatePanels()
	out(200, map[string]any{"ok": true, "state": a.state(60)})
	return true
}

type bundleJournal struct {
	Before SettingsBundle `json:"before"`
	After  SettingsBundle `json:"after"`
}

func (a *Admin) restoreBundle(before, after SettingsBundle) error {
	if a.dataDir == "" {
		return errors.New("持久目录不可用")
	}
	a.cfg.operationMu.Lock()
	defer a.cfg.operationMu.Unlock()
	remarksWriteMu.Lock()
	defer remarksWriteMu.Unlock()
	if fingerprint(a.cfg.Get()) != fingerprint(before.Farm) || fingerprint(loadRemarks(a.dataDir)) != fingerprint(before.Remarks) || fingerprint(a.bridge.ops.Routing()) != fingerprint(before.Routing) {
		return fmt.Errorf("设置已变化，请重新预览：%w", errConfigChanged)
	}
	if a.levelup != nil {
		unlock, err := a.levelup.engine.LockConfigRestore()
		if err != nil {
			return err
		}
		defer unlock()
		if before.Levelup == nil || levelup.ConfigRevision(a.levelup.engine.Config) != levelup.ConfigRevision(*before.Levelup) {
			return fmt.Errorf("等级配置已变化，请重新预览：%w", errConfigChanged)
		}
	}
	raw, _ := json.Marshal(bundleJournal{before, after})
	journal := filepath.Join(a.dataDir, "settings-restore.pending.json")
	if err := writePrivateFile(journal, raw); err != nil {
		return errors.New("无法写入恢复事务")
	}
	if err := writePrivateFile(filepath.Join(a.dataDir, "settings-restore.previous.json"), raw); err != nil {
		_ = os.Remove(journal)
		return errors.New("无法保存恢复前备份")
	}
	apply := func(b SettingsBundle) error {
		if err := a.cfg.setUnderOperationLock(b.Farm, ""); err != nil {
			return err
		}
		if err := a.bridge.ops.SetRouting(b.Routing); err != nil {
			return err
		}
		raw, _ := json.Marshal(b.Remarks)
		if err := writePrivateFile(remarksPath(a.dataDir), raw); err != nil {
			return err
		}
		if b.Levelup != nil {
			if err := a.levelup.engine.RestoreConfigLocked(a.levelup.admin.ConfigPath, *b.Levelup); err != nil {
				return err
			}
		}
		return nil
	}
	if err := apply(after); err != nil {
		if rollback := apply(before); rollback != nil {
			return errors.New("恢复未完成；已保留事务文件，重启后自动恢复原设置")
		}
		_ = os.Remove(journal)
		return fmt.Errorf("恢复失败，已还原原设置：%w", err)
	}
	if err := os.Remove(journal); err != nil {
		if rollback := apply(before); rollback != nil {
			return errors.New("恢复事务未能结束；已保留事务文件，重启后自动恢复原设置")
		}
		return errors.New("无法结束恢复事务，已恢复原设置；请检查数据目录权限")
	}
	return nil
}

// Finish rollback before services start if the process stopped mid-restore.
func recoverSettingsRestore(dir string) error {
	if dir == "" {
		return errors.New("恢复事务需要持久数据目录")
	}
	path := filepath.Join(dir, "settings-restore.pending.json")
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var journal bundleJournal
	if err = json.Unmarshal(raw, &journal); err != nil {
		return err
	}
	b := journal.Before
	if b.Schema != 1 || b.Remarks == nil || b.Routing.Accounts == nil || b.Routing.Groups == nil {
		return errors.New("恢复事务格式无效")
	}
	write := func(name string, v any) error {
		data, err := json.Marshal(v)
		if err != nil {
			return err
		}
		return writePrivateFile(filepath.Join(dir, name), data)
	}
	if err = write("config.json", map[string]any{"farm": b.Farm}); err != nil {
		return err
	}
	operations := map[string]json.RawMessage{}
	if raw, err = os.ReadFile(filepath.Join(dir, "operations.json")); err == nil {
		if err = json.Unmarshal(raw, &operations); err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	routing, _ := json.Marshal(b.Routing)
	operations["routing"] = routing
	delete(operations, "Routing")
	if err = write("operations.json", operations); err != nil {
		return err
	}
	if err = write("remarks.json", b.Remarks); err != nil {
		return err
	}
	if b.Levelup != nil {
		if err = write(filepath.Join("levelup", "config.json"), b.Levelup); err != nil {
			return err
		}
	}
	return os.Remove(path)
}
