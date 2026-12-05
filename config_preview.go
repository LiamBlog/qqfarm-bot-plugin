package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"reflect"
	"strings"
)

var errConfigChanged = errors.New("当前配置已变化，请重新读取并核对后再保存或恢复")

type configChange struct {
	Field  string `json:"field"`
	Before string `json:"before"`
	After  string `json:"after"`
}

func farmFingerprint(f FarmConfig) string {
	raw, _ := json.Marshal(f)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// Configuration previews contain descriptions, never raw credentials or webhook URLs.
func previewConfigChanges(current, target FarmConfig) []configChange {
	out := []configChange{}
	clean := func(s string) string {
		for _, f := range []FarmConfig{current, target} {
			for _, p := range f.Panels {
				for _, secret := range []string{p.Token, p.Password, p.AccessCode, p.Username} {
					if secret != "" {
						s = strings.ReplaceAll(s, secret, "[已隐藏]")
					}
				}
			}
			if f.Webhook != "" {
				s = strings.ReplaceAll(s, f.Webhook, "[已隐藏]")
			}
		}
		return strings.Map(func(r rune) rune {
			if r < 32 {
				return -1
			}
			return r
		}, s)
	}
	add := func(field string, before, after any) {
		if !reflect.DeepEqual(before, after) {
			out = append(out, configChange{field, clean(fmt.Sprint(before)), clean(fmt.Sprint(after))})
		}
	}
	add("自动推送", current.Enabled, target.Enabled)
	add("上线推送", current.PushOnLogin, target.PushOnLogin)
	add("定时刷新（分钟）", current.RefreshMinutes, target.RefreshMinutes)
	add("Code 保鲜（小时）", current.StaleHours, target.StaleHours)
	add("自动巡检", current.AutoRepair, target.AutoRepair)
	add("巡检间隔（分钟）", current.RepairMinutes, target.RepairMinutes)
	add("告警失败阈值", current.AlertFails, target.AlertFails)
	add("面板策略", current.PanelStrategy, target.PanelStrategy)
	add("推送并发", current.MaxConcurrent, target.MaxConcurrent)
	add("熔断失败阈值", current.CircuitFails, target.CircuitFails)
	add("熔断冷却（分钟）", current.CircuitCooldownMinutes, target.CircuitCooldownMinutes)
	add("默认面板序号", current.ActivePanel+1, target.ActivePanel+1)
	if current.Webhook != target.Webhook {
		out = append(out, configChange{"通知 Webhook", "当前值（已隐藏）", "备份值（已隐藏）"})
	}
	host := func(raw string) string {
		u, err := url.Parse(raw)
		if err != nil {
			return "地址已变更"
		}
		return clean(u.Scheme + "://" + u.Host)
	}
	n := len(current.Panels)
	if len(target.Panels) > n {
		n = len(target.Panels)
	}
	for i := 0; i < n; i++ {
		field := fmt.Sprintf("面板 %d", i+1)
		if i >= len(current.Panels) {
			out = append(out, configChange{field, "无", host(target.Panels[i].BaseURL)})
			continue
		}
		if i >= len(target.Panels) {
			out = append(out, configChange{field, host(current.Panels[i].BaseURL), "移除"})
			continue
		}
		a, b := current.Panels[i], target.Panels[i]
		add(field+" · 名称", a.Label, b.Label)
		if a.BaseURL != b.BaseURL {
			out = append(out, configChange{field + " · 地址", host(a.BaseURL), host(b.BaseURL)})
		}
		add(field+" · 优先级", a.Priority, b.Priority)
		add(field+" · 暂停自动推送", a.Paused, b.Paused)
		add(field+" · 认证方式", a.mode(), b.mode())
		if a.AccessCode != b.AccessCode || a.Token != b.Token || a.Username != b.Username || a.Password != b.Password {
			out = append(out, configChange{field + " · 登录凭据", "当前值（已隐藏）", "备份值（已隐藏）"})
		}
	}
	return out
}
