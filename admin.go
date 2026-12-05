package main

import (
	"crypto/subtle"
	"embed"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed web/*
var webFS embed.FS

type Admin struct {
	writeMu sync.Mutex
	levelup *levelupService
	cfg     *Config
	bridge  *Bridge
	dataDir string
	token   string
	origin  string

	cacheMu       sync.Mutex
	botsError     string
	botsAt        time.Time
	bots          []Bot
	panelAt       time.Time
	panels        []map[string]any
	botsLoading   chan struct{}
	botsAttempt   time.Time
	panelsLoading chan struct{}
	panelAttempt  time.Time
	panelKey      string
	panelEpoch    uint64
}

func newAdmin(cfg *Config, bridge *Bridge, dataDir string) *Admin {
	prepareAdminAssets()
	a := &Admin{cfg: cfg, bridge: bridge, dataDir: dataDir}
	a.token = readTokenFile()
	a.origin = strings.TrimSpace(getenv("MENGKA_PLUGIN_ADMIN_ORIGIN", ""))
	return a
}

func readTokenFile() string {
	path := strings.TrimSpace(getenv("MENGKA_PLUGIN_ADMIN_TOKEN_FILE", ""))
	if path == "" {
		return ""
	}
	raw, err := readFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func (a *Admin) allowed(r *http.Request) bool {
	if a.token != "" {
		got := r.Header.Get("x-mengka-managed-token")
		if subtle.ConstantTimeCompare([]byte(got), []byte(a.token)) != 1 {
			return false
		}
	}
	if a.origin != "" {
		if o := r.Header.Get("Origin"); o != "" && o != a.origin {
			return false
		}
	}
	return true
}

func (a *Admin) state(historyLimit int) map[string]any { return a.stateView(historyLimit, "") }
func (a *Admin) stateView(historyLimit int, view string) map[string]any {
	farm := a.cfg.Get()
	routing := a.bridge.ops.Routing()
	remarks := loadRemarks(a.dataDir)
	now := time.Now().UnixMilli()

	accounts := []any{}
	for _, bot := range a.botsCached() {
		if !bot.isAndroid() {
			continue
		}
		var codeAge any
		if ts, ok := a.bridge.PushTime(bot.SelfID); ok {
			codeAge = now - ts
		}
		accounts = append(accounts, map[string]any{
			"self_id":          bot.SelfID,
			"protocol_id":      bot.ProtocolID,
			"nickname":         bot.Nickname,
			"remark":           remarks[strconv.FormatInt(bot.SelfID, 10)],
			"online":           bot.Online,
			"platform":         bot.Platform,
			"protocol_version": bot.ProtoVer,
			"level":            bot.Level,
			"friend_count":     bot.FriendCount,
			"group_count":      bot.GroupCount,
			"extra_info":       bot.ExtraInfo,
			"code_age_ms":      codeAge,
		})
	}

	panels := a.panelsCached()
	for _, panel := range panels {
		if base, ok := panel["baseUrl"].(string); ok {
			fails, alerting := a.bridge.alertInfo(base)
			panel["fails"] = fails
			panel["alert"] = alerting
		}
	}

	panelMeta := []map[string]any{}
	for _, p := range farm.Panels {
		panelMeta = append(panelMeta, map[string]any{
			"label": p.Label, "baseUrl": p.BaseURL, "priority": p.Priority, "paused": p.Paused, "hasCode": p.AccessCode != "",
			"mode": p.mode(), "authMode": p.AuthMode, "username": p.Username,
			"hasPassword": p.Password != "", "hasToken": p.Token != "",
			"hasAuth": p.hasAuth(),
		})
	}

	history := []Activity{}
	if view == "" {
		for _, item := range a.bridge.History(historyLimit) {
			history = append(history, item)
		}
	}
	nextRefresh, nextStale, nextRepair := a.bridge.Schedule()

	result := map[string]any{
		"routing_revision":  fingerprint(routing),
		"config_revision":   farmFingerprint(farm),
		"version":           version,
		"plugin_id":         pluginID,
		"instance_id":       instanceID,
		"ipc_ready":         true,
		"levelup_available": a.levelupAvailable(),
		"data_path":         a.dataDir,
		"schedule":          map[string]any{"nextRefreshAt": nextRefresh, "nextStaleAt": nextStale, "nextRepairAt": nextRepair},
		"config": map[string]any{
			"enabled":                farm.Enabled,
			"pushOnLogin":            farm.PushOnLogin,
			"refreshMinutes":         farm.RefreshMinutes,
			"staleHours":             farm.StaleHours,
			"autoRepair":             farm.AutoRepair,
			"repairMinutes":          farm.RepairMinutes,
			"webhook":                farm.Webhook,
			"alertFails":             farm.AlertFails,
			"panelStrategy":          farm.PanelStrategy,
			"maxConcurrent":          farm.MaxConcurrent,
			"circuitFails":           farm.CircuitFails,
			"circuitCooldownMinutes": farm.CircuitCooldownMinutes,
			"activePanel":            farm.ActivePanel,
			"panels":                 panelMeta,
		},
		"accounts":     accounts,
		"panels":       panels,
		"retries":      nil,
		"stats":        a.bridge.ops.Stats(),
		"routing":      routing,
		"task_summary": a.unifiedSummary(),
		"sources":      a.sourceStatus(),
		"history":      history,
		"now":          now,
	}
	if view == "" {
		result["tasks"] = a.unifiedTasks()
		result["retries"] = a.bridge.RetryQueue()
	} else {
		result["view"] = view
		delete(result, "history")
		delete(result, "retries")
	}
	return result
}

func (a *Admin) handler(w http.ResponseWriter, r *http.Request) { a.serve(w, r, true) }

// uiHandler 直连管理页：仅本机监听，不下发跨域头，避免任意网页读取本地端口。
func (a *Admin) uiHandler(w http.ResponseWriter, r *http.Request) { a.serve(w, r, false) }

func (a *Admin) serve(w http.ResponseWriter, r *http.Request, allowCORS bool) {
	cors := map[string]string{}
	if allowCORS {
		cors = map[string]string{
			"Access-Control-Allow-Origin":  "*",
			"Access-Control-Allow-Methods": "GET,POST,OPTIONS",
			"Access-Control-Allow-Headers": "Content-Type, x-mengka-managed-token",
		}
		if a.origin != "" {
			cors["Access-Control-Allow-Origin"] = a.origin
		}
	}
	jsonOut := func(code int, body any) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		for k, v := range cors {
			w.Header().Set(k, v)
		}
		w.WriteHeader(code)
		_ = json.NewEncoder(w).Encode(body)
	}
	readBody := func() map[string]any {
		var body map[string]any
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&body)
		if body == nil {
			body = map[string]any{}
		}
		return body
	}

	if a.serveLevelup(w, r, allowCORS) {
		return
	}

	if r.Method == http.MethodOptions {
		for k, v := range cors {
			w.Header().Set(k, v)
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}

	switch r.URL.Path {
	case "/api/managed/health":
		jsonOut(200, map[string]any{"ready": true, "connected": true, "configured": true, "active": true})
		return
	case "/api/managed/control":
		jsonOut(200, map[string]any{"active": true})
		return
	}

	if !a.allowed(r) {
		jsonOut(403, map[string]any{"error": "forbidden"})
		return
	}

	if a.serveAdminAsset(w, r) {
		return
	}
	settingsWrite := strings.HasPrefix(r.URL.Path, "/api/config") || strings.HasPrefix(r.URL.Path, "/api/backup/") || r.URL.Path == "/api/remarks" || r.URL.Path == "/api/routing"
	if r.Method == http.MethodPost && settingsWrite {
		a.writeMu.Lock()
		defer a.writeMu.Unlock()
	}
	if a.serveBundle(w, r) {
		return
	}

	if a.serveOperations(w, r) {
		return
	}
	switch {
	case r.URL.Path == "/api/state" && r.Method == http.MethodGet:
		limit, _ := strconv.Atoi(r.URL.Query().Get("h"))
		if limit <= 0 {
			limit = 60
		}
		if limit > 200 {
			limit = 200
		}
		view := r.URL.Query().Get("view")
		switch view {
		case "", "accounts", "panels", "activity", "settings":
		default:
			jsonOut(400, map[string]any{"error": "无效的页面类型"})
			return
		}
		jsonOut(200, a.stateView(limit, view))

	case r.URL.Path == "/api/push" && r.Method == http.MethodPost:
		body := readBody()
		selfID := int64(toFloat(body["self_id"]))
		if selfID <= 0 {
			jsonOut(400, map[string]any{"error": "self_id 无效"})
			return
		}
		index := a.cfg.Get().ActivePanel
		if v, ok := body["panel"]; ok {
			index = int(toFloat(v))
		}
		bot := Bot{SelfID: selfID, ProtocolID: int64(toFloat(body["protocol_id"])), Nickname: stringField(body, "nickname")}
		result, err := a.bridge.PushAccount(bot, index)
		if err != nil {
			jsonOut(400, map[string]any{"error": err.Error()})
			return
		}
		a.invalidatePanels()
		jsonOut(200, map[string]any{"ok": true, "result": result, "state": a.state(60)})

	case r.URL.Path == "/api/push_all" && r.Method == http.MethodPost:
		body := readBody()
		index := a.cfg.Get().ActivePanel
		if v, ok := body["panel"]; ok {
			index = int(toFloat(v))
		}
		results := a.bridge.PushAllOnline(index)
		a.invalidatePanels()
		jsonOut(200, map[string]any{"ok": true, "results": results, "state": a.state(60)})

	case r.URL.Path == "/api/broadcast" && r.Method == http.MethodPost:
		body := readBody()
		selfID := int64(toFloat(body["self_id"]))
		if selfID <= 0 {
			jsonOut(400, map[string]any{"error": "self_id 无效"})
			return
		}
		bot := Bot{SelfID: selfID, ProtocolID: int64(toFloat(body["protocol_id"])), Nickname: stringField(body, "nickname")}
		results, err := a.bridge.Broadcast(bot)
		a.invalidatePanels()
		if err != nil {
			jsonOut(400, map[string]any{"error": err.Error(), "results": results})
			return
		}
		jsonOut(200, map[string]any{"ok": true, "results": results, "state": a.state(60)})

	case r.URL.Path == "/api/test_panel" && r.Method == http.MethodPost:
		body := readBody()
		index := a.cfg.Get().ActivePanel
		if v, ok := body["panel"]; ok {
			index = int(toFloat(v))
		}
		result, err := a.bridge.TestPanel(index)
		a.invalidatePanels()
		if err != nil {
			jsonOut(200, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		jsonOut(200, map[string]any{"ok": true, "result": result})

	case r.URL.Path == "/api/remarks" && r.Method == http.MethodPost:
		body := readBody()
		selfID := int64(toFloat(body["self_id"]))
		if selfID <= 0 {
			jsonOut(400, map[string]any{"error": "self_id 无效"})
			return
		}
		if err := saveRemark(a.dataDir, selfID, stringField(body, "remark")); err != nil {
			jsonOut(400, map[string]any{"error": err.Error()})
			return
		}
		jsonOut(200, map[string]any{"ok": true, "state": a.state(60)})

	case r.URL.Path == "/api/repair_now" && r.Method == http.MethodPost:
		results := a.bridge.RepairMissing()
		a.invalidatePanels()
		jsonOut(200, map[string]any{"ok": true, "results": results, "state": a.state(60)})

	case r.URL.Path == "/api/history_clear" && r.Method == http.MethodPost:
		a.bridge.ClearActivity()
		jsonOut(200, map[string]any{"ok": true, "state": a.state(60)})

	case r.URL.Path == "/api/logs" && r.Method == http.MethodGet:
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		if limit <= 0 {
			limit = 200
		}
		if limit > logBufferSize {
			limit = logBufferSize
		}
		jsonOut(200, map[string]any{"ok": true, "lines": RecentLogs(limit)})

	case r.URL.Path == "/api/config/backups" && r.Method == http.MethodGet:
		jsonOut(200, map[string]any{"backups": listConfigBackups(a.cfg.Path)})
		return

	case r.URL.Path == "/api/config/backups/preview" && r.Method == http.MethodGet:
		name := strings.TrimSpace(r.URL.Query().Get("name"))
		farm, err := readConfigBackup(a.cfg.Path, name)
		if err != nil || len(farm.Panels) == 0 || len(farm.Panels) > 8 {
			jsonOut(400, map[string]any{"error": "无法预览该配置备份"})
			return
		}
		current := a.cfg.Get()
		jsonOut(200, map[string]any{"name": name, "fingerprint": farmFingerprint(farm), "currentFingerprint": farmFingerprint(current), "changes": previewConfigChanges(current, farm)})
		return

	case r.URL.Path == "/api/config/rollback" && r.Method == http.MethodPost:
		body := readBody()
		name, _ := body["name"].(string)
		farm, err := readConfigBackup(a.cfg.Path, strings.TrimSpace(name))
		if err != nil {
			jsonOut(400, map[string]any{"error": "无法读取配置备份：" + err.Error()})
			return
		}
		if len(farm.Panels) == 0 || len(farm.Panels) > 8 {
			jsonOut(400, map[string]any{"error": "备份中的面板数量需在 1–8 个之间"})
			return
		}
		if expected, _ := body["expectedFingerprint"].(string); expected != "" && expected != farmFingerprint(farm) {
			jsonOut(409, map[string]any{"error": "备份内容已变化，请重新预览后再回滚"})
			return
		}
		if expected, _ := body["expectedCurrentFingerprint"].(string); expected != "" && expected != farmFingerprint(a.cfg.Get()) {
			jsonOut(409, map[string]any{"error": "当前配置已变化，请重新预览后再回滚"})
			return
		}
		expectedCurrent, _ := body["expectedCurrentFingerprint"].(string)
		if err := a.cfg.SetIfUnchanged(farm, expectedCurrent); err != nil {
			if err == errConfigChanged {
				jsonOut(409, map[string]any{"error": err.Error()})
				return
			}
			jsonOut(500, map[string]any{"error": "回滚保存失败"})
			return
		}
		a.bridge.clearTokens()
		a.bridge.ops.SetConcurrency(farm.MaxConcurrent)
		a.bridge.StartTimers()
		a.invalidatePanels()
		logf("已从配置备份回滚：%s", name)
		jsonOut(200, map[string]any{"ok": true, "state": a.state(60)})
		return

	case r.URL.Path == "/api/config/export" && r.Method == http.MethodGet:
		farm := a.cfg.Get()
		panels := []map[string]any{}
		for _, p := range farm.Panels {
			// 不导出访问 Code 与管理员密码
			panels = append(panels, map[string]any{"label": p.Label, "baseUrl": p.BaseURL, "priority": p.Priority, "paused": p.Paused, "mode": p.mode(), "authMode": p.AuthMode, "username": p.Username, "hasToken": p.Token != ""})
		}
		payload := map[string]any{
			"version": version, "exportedAt": time.Now().UnixMilli(),
			"farm": map[string]any{
				"enabled": farm.Enabled, "pushOnLogin": farm.PushOnLogin,
				"refreshMinutes": farm.RefreshMinutes, "staleHours": farm.StaleHours,
				"autoRepair": farm.AutoRepair, "repairMinutes": farm.RepairMinutes,
				"webhook": farm.Webhook, "alertFails": farm.AlertFails,
				"panelStrategy": farm.PanelStrategy, "maxConcurrent": farm.MaxConcurrent,
				"circuitFails": farm.CircuitFails, "circuitCooldownMinutes": farm.CircuitCooldownMinutes,
				"activePanel": farm.ActivePanel, "panels": panels,
			},
		}
		data, err := json.MarshalIndent(payload, "", "  ")
		if err != nil {
			jsonOut(500, map[string]any{"error": "导出失败：" + err.Error()})
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Content-Disposition", "attachment; filename=qqfarm-bot-config.json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(200)
		w.Write(append(data, '\n'))

	case r.URL.Path == "/api/config/import" && r.Method == http.MethodPost:
		body := readBody()
		farm, ok := body["farm"].(map[string]any)
		if !ok {
			jsonOut(400, map[string]any{"error": "缺少 farm 配置"})
			return
		}
		next := a.cfg.Get()
		if v, ok := farm["enabled"].(bool); ok {
			next.Enabled = v
		}
		if v, ok := farm["pushOnLogin"].(bool); ok {
			next.PushOnLogin = v
		}
		if _, ok := farm["refreshMinutes"]; ok {
			next.RefreshMinutes = clampRefresh(int(toFloat(farm["refreshMinutes"])))
		}
		if _, ok := farm["staleHours"]; ok {
			next.StaleHours = clampStale(int(toFloat(farm["staleHours"])))
		}
		if v, ok := farm["autoRepair"].(bool); ok {
			next.AutoRepair = v
		}
		if _, ok := farm["repairMinutes"]; ok {
			next.RepairMinutes = clampRepair(int(toFloat(farm["repairMinutes"])))
		}
		if v, ok := farm["webhook"].(string); ok {
			next.Webhook = strings.TrimSpace(v)
		}
		if _, ok := farm["alertFails"]; ok {
			next.AlertFails = clampAlert(int(toFloat(farm["alertFails"])))
		}
		if v, ok := farm["panelStrategy"].(string); ok {
			next.PanelStrategy = normalizePanelStrategy(v)
		}
		if _, ok := farm["maxConcurrent"]; ok {
			next.MaxConcurrent = clampConcurrent(int(toFloat(farm["maxConcurrent"])))
		}
		if _, ok := farm["circuitFails"]; ok {
			next.CircuitFails = clampCircuitFails(int(toFloat(farm["circuitFails"])))
		}
		if _, ok := farm["circuitCooldownMinutes"]; ok {
			next.CircuitCooldownMinutes = clampCircuitCooldown(int(toFloat(farm["circuitCooldownMinutes"])))
		}
		list, _ := farm["panels"].([]any)
		panels := []Panel{}
		for i, item := range list {
			p, _ := item.(map[string]any)
			label := strings.TrimSpace(stringField(p, "label"))
			if label == "" {
				label = fmt.Sprintf("FARM%d", i+1)
			}
			panels = append(panels, Panel{
				Label:      label,
				Priority:   int(toFloat(p["priority"])),
				Paused:     panelPaused(p, next.Panels, strings.TrimRight(strings.TrimSpace(stringField(p, "baseUrl")), "/")),
				BaseURL:    strings.TrimRight(strings.TrimSpace(stringField(p, "baseUrl")), "/"),
				AccessCode: strings.TrimSpace(stringField(p, "accessCode")),
				Username:   strings.TrimSpace(stringField(p, "username")),
				Password:   strings.TrimSpace(stringField(p, "password")),
				Token:      strings.TrimSpace(stringField(p, "token")),
				AuthMode:   panelAuthMode(p),
			})
		}
		migrated := normalizePanels(panels)
		if len(migrated) == 0 || len(migrated) > 8 {
			jsonOut(400, map[string]any{"error": "面板数量需在 1–8 之间"})
			return
		}
		// 导入未带凭据时，按地址沿用现有 Code / 密码 / Token
		for i, p := range migrated {
			for _, old := range next.Panels {
				if old.BaseURL != p.BaseURL {
					continue
				}
				switch p.mode() {
				case "token":
					if p.Token == "" {
						migrated[i].Token = old.Token
					}
				case "admin":
					if p.Password == "" && p.Username == old.Username {
						migrated[i].Password = old.Password
					}
				case "code":
					if p.AccessCode == "" {
						migrated[i].AccessCode = old.AccessCode
					}
				}
				break
			}
		}
		next.Panels = migrated
		next.ActivePanel = clampIndex(int(toFloat(farm["activePanel"])), len(migrated))
		if err := a.cfg.Set(next); err != nil {
			jsonOut(500, map[string]any{"error": "配置保存失败"})
			return
		}
		a.bridge.clearTokens()
		a.bridge.ops.SetConcurrency(next.MaxConcurrent)
		a.bridge.StartTimers()
		a.invalidatePanels()
		logf("配置已通过导入更新：%d 个面板", len(migrated))
		jsonOut(200, map[string]any{"ok": true, "state": a.state(60)})

	case r.URL.Path == "/api/config" && r.Method == http.MethodPost:
		body := readBody()
		farm, ok := body["farm"].(map[string]any)
		if !ok {
			jsonOut(400, map[string]any{"error": "缺少 farm 配置"})
			return
		}
		next := a.cfg.Get()
		expected := stringField(body, "expectedRevision")
		if expected != "" && expected != farmFingerprint(next) {
			jsonOut(409, map[string]any{"error": "配置已被其他页面修改，请刷新并核对后保存"})
			return
		}
		if expected == "" {
			expected = farmFingerprint(next)
		}
		if v, ok := farm["enabled"].(bool); ok {
			next.Enabled = v
		}
		if v, ok := farm["pushOnLogin"].(bool); ok {
			next.PushOnLogin = v
		}
		if _, ok := farm["refreshMinutes"]; ok {
			next.RefreshMinutes = clampRefresh(int(toFloat(farm["refreshMinutes"])))
		}
		if _, ok := farm["staleHours"]; ok {
			next.StaleHours = clampStale(int(toFloat(farm["staleHours"])))
		}
		if v, ok := farm["autoRepair"].(bool); ok {
			next.AutoRepair = v
		}
		if _, ok := farm["repairMinutes"]; ok {
			next.RepairMinutes = clampRepair(int(toFloat(farm["repairMinutes"])))
		}
		if v, ok := farm["webhook"].(string); ok {
			next.Webhook = strings.TrimSpace(v)
		}
		if _, ok := farm["alertFails"]; ok {
			next.AlertFails = clampAlert(int(toFloat(farm["alertFails"])))
		}
		if v, ok := farm["panelStrategy"].(string); ok {
			next.PanelStrategy = normalizePanelStrategy(v)
		}
		if _, ok := farm["maxConcurrent"]; ok {
			next.MaxConcurrent = clampConcurrent(int(toFloat(farm["maxConcurrent"])))
		}
		if _, ok := farm["circuitFails"]; ok {
			next.CircuitFails = clampCircuitFails(int(toFloat(farm["circuitFails"])))
		}
		if _, ok := farm["circuitCooldownMinutes"]; ok {
			next.CircuitCooldownMinutes = clampCircuitCooldown(int(toFloat(farm["circuitCooldownMinutes"])))
		}
		_, hasPanels := farm["panels"]
		_, hasBaseURL := farm["baseUrl"]
		if hasPanels || hasBaseURL {
			candidate := rawFarm{
				Enabled:                boolPtr(next.Enabled),
				PushOnLogin:            boolPtr(next.PushOnLogin),
				RefreshMinutes:         intPtr(next.RefreshMinutes),
				StaleHours:             intPtr(next.StaleHours),
				Webhook:                stringPtr(next.Webhook),
				AlertFails:             intPtr(next.AlertFails),
				PanelStrategy:          next.PanelStrategy,
				MaxConcurrent:          next.MaxConcurrent,
				CircuitFails:           next.CircuitFails,
				CircuitCooldownMinutes: next.CircuitCooldownMinutes,
			}
			if hasPanels {
				list, _ := farm["panels"].([]any)
				panels := []Panel{}
				for i, item := range list {
					p, _ := item.(map[string]any)
					label := strings.TrimSpace(stringField(p, "label"))
					if label == "" {
						label = fmt.Sprintf("FARM%d", i+1)
					}
					panels = append(panels, Panel{
						Label:      label,
						Priority:   int(toFloat(p["priority"])),
						Paused:     panelPaused(p, next.Panels, strings.TrimRight(strings.TrimSpace(stringField(p, "baseUrl")), "/")),
						BaseURL:    strings.TrimRight(strings.TrimSpace(stringField(p, "baseUrl")), "/"),
						AccessCode: strings.TrimSpace(stringField(p, "accessCode")),
						Username:   strings.TrimSpace(stringField(p, "username")),
						Password:   strings.TrimSpace(stringField(p, "password")),
						Token:      strings.TrimSpace(stringField(p, "token")),
						AuthMode:   normalizeAuthMode(stringField(p, "authMode")),
					})
				}
				if len(panels) > 8 {
					panels = panels[:8]
				}
				candidate.Panels = panels
			} else {
				candidate.BaseURL = strings.TrimRight(strings.TrimSpace(stringField(farm, "baseUrl")), "/")
				candidate.AccessCode = strings.TrimSpace(stringField(farm, "accessCode"))
			}
			migrated := migrateFarm(candidate)
			if len(migrated.Panels) == 0 {
				jsonOut(400, map[string]any{"error": "至少保留 1 个有效面板"})
				return
			}
			// 编辑时留空的 Code / 密码 / Token 保留原值
			for i, p := range migrated.Panels {
				for _, old := range next.Panels {
					if old.BaseURL != p.BaseURL {
						continue
					}
					switch p.mode() {
					case "token":
						if p.Token == "" {
							migrated.Panels[i].Token = old.Token
						}
					case "admin":
						if p.Password == "" && p.Username == old.Username {
							migrated.Panels[i].Password = old.Password
						}
					case "code":
						if p.AccessCode == "" {
							migrated.Panels[i].AccessCode = old.AccessCode
						}
					}
					break
				}
			}
			next.Panels = migrated.Panels
			a.bridge.clearTokens()
			if _, ok := farm["activePanel"]; ok {
				next.ActivePanel = clampIndex(int(toFloat(farm["activePanel"])), len(next.Panels))
			} else {
				next.ActivePanel = clampIndex(next.ActivePanel, len(next.Panels))
			}
		} else if _, ok := farm["activePanel"]; ok {
			next.ActivePanel = clampIndex(int(toFloat(farm["activePanel"])), len(next.Panels))
		}
		if err := a.cfg.SetIfUnchanged(next, expected); err != nil {
			if err == errConfigChanged {
				jsonOut(409, map[string]any{"error": "配置已被其他页面修改，草稿已保留，请刷新后核对"})
				return
			}
			jsonOut(500, map[string]any{"error": "配置保存失败"})
			return
		}
		a.bridge.ops.SetConcurrency(next.MaxConcurrent)
		a.bridge.StartTimers()
		a.invalidatePanels()
		logf("配置已通过管理端更新")
		jsonOut(200, map[string]any{"ok": true, "state": a.state(60)})

	default:
		jsonOut(404, map[string]any{"error": "not found"})
	}
}

func (a *Admin) start() {
	port := strings.TrimSpace(getenv("MENGKA_PLUGIN_ADMIN_PORT", ""))
	host := getenv("MENGKA_PLUGIN_ADMIN_HOST", "127.0.0.1")
	if port == "" || port == "0" {
		logf("未注入管理端端口，跳过管理端启动")
	} else {
		srv := &http.Server{
			Addr:              net.JoinHostPort(host, port),
			Handler:           http.HandlerFunc(a.handler),
			ReadHeaderTimeout: 5 * time.Second,
		}
		go func() {
			logf("框架管理端已监听 %s", srv.Addr)
			if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
				logf("管理端启动失败：%v", err)
			}
		}()
	}
	// 直连管理页端口（框架可选注入）：默认只绑本机，需外部访问时显式设置
	// MENGKA_PLUGIN_UI_INSECURE=1 且自担风险（该端口不校验令牌）。
	uiPort := strings.TrimSpace(getenv("MENGKA_PLUGIN_UI_PORT", ""))
	if uiPort != "" && uiPort != "0" && uiPort != port {
		uiHost := getenv("MENGKA_PLUGIN_UI_HOST", "127.0.0.1")
		if getenv("MENGKA_PLUGIN_UI_INSECURE", "") == "1" {
			uiHost = "0.0.0.0"
			logf("警告：直连管理页绑定 0.0.0.0 且不校验令牌，请确认端口未暴露到公网")
		}
		srv := &http.Server{
			Addr:              net.JoinHostPort(uiHost, uiPort),
			Handler:           http.HandlerFunc(a.uiHandler),
			ReadHeaderTimeout: 5 * time.Second,
		}
		go func() {
			logf("直连管理页已监听 %s", srv.Addr)
			if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
				logf("直连管理页启动失败：%v", err)
			}
		}()
	}
}

func clampIndex(i, length int) int {
	if length <= 0 {
		return 0
	}
	if i < 0 {
		return 0
	}
	if i >= length {
		return length - 1
	}
	return i
}

func boolPtr(v bool) *bool       { return &v }
func intPtr(v int) *int          { return &v }
func stringPtr(v string) *string { return &v }
func stringField(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[key].(string); ok {
		return v
	}
	return ""
}

// panelPaused preserves the existing pause state for older clients that omit the field.
func panelPaused(input map[string]any, existing []Panel, baseURL string) bool {
	if paused, ok := input["paused"].(bool); ok {
		return paused
	}
	for _, panel := range existing {
		if panel.BaseURL == baseURL {
			return panel.Paused
		}
	}
	return false
}

// panelAuthMode 读取显式认证方式；兼容只带 mode 字段的旧导出配置。
func panelAuthMode(m map[string]any) string {
	mode := normalizeAuthMode(stringField(m, "authMode"))
	if mode == "" {
		mode = normalizeAuthMode(stringField(m, "mode"))
	}
	return mode
}

func normalizeAuthMode(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "token", "admin", "code":
		return strings.ToLower(strings.TrimSpace(v))
	}
	return ""
}
