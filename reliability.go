package main

import (
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"sync"
	"time"
)

// retryDelay spreads retries without changing explicit user-scheduled initial delays.
func retryDelay(base time.Duration) time.Duration {
	if base <= 0 {
		return 0
	}
	span := base / 5
	if span == 0 {
		return base
	}
	return base - span + time.Duration(rand.Int64N(int64(2*span+1)))
}

func (o *Operations) automaticTaskAllowed(bot Bot, base string, failedOver bool) bool {
	if !o.bridge.cfg.Get().Enabled {
		return false
	}
	if !failedOver || normalizePanelStrategy(o.bridge.cfg.Get().PanelStrategy) != "primary_backup" {
		return o.AutoAllowed(bot, base)
	}
	for _, candidate := range o.candidateTargets(bot, true) {
		if candidate == base {
			return true
		}
	}
	return false
}

// Only automatic primary/backup tasks may change destination, and only inside the current account route.
func (o *Operations) failoverTask(t *PushTask, bot Bot, failed map[string]bool) bool {
	if t.Source != "automatic" {
		return false
	}
	o.bridge.cfg.operationMu.RLock()
	defer o.bridge.cfg.operationMu.RUnlock()
	farm := o.bridge.cfg.Get()
	if !farm.Enabled || normalizePanelStrategy(farm.PanelStrategy) != "primary_backup" {
		return false
	}
	for _, base := range o.candidateTargets(bot, true) {
		if failed[base] {
			continue
		}
		label := ""
		for _, p := range farm.Panels {
			if p.BaseURL == base {
				label = p.Label
				break
			}
		}
		if label == "" {
			continue
		}
		o.mu.Lock()
		conflict := false
		for _, other := range o.tasks {
			if other != t && other.SelfID == t.SelfID && other.ProtocolID == t.ProtocolID && other.PanelURL == base && taskActive(other.Status) {
				conflict = true
				break
			}
		}
		if conflict {
			o.mu.Unlock()
			continue
		}
		previous := t.Panel
		t.PanelURL, t.Panel = base, label
		t.Failovers++
		t.Status, t.Stage, t.NextAt, t.UpdatedAt = "queued", "原目标明确失败，正在切换备用面板", 0, time.Now().UnixMilli()
		o.mu.Unlock()
		o.saveLogged()
		o.bridge.LogActivity("task", "主备面板切换", fmt.Sprintf("%s → %s（任务 %s）", previous, label, t.ID), nil)
		return true
	}
	return false
}

var errPanelCircuitUnavailable = errors.New("面板自动熔断或恢复探测正在进行，请稍后重试；手动检测仍可使用")

// Status polling and automatic pushes share the same single recovery probe.
// Routing reads remain side-effect free; a probe is reserved only when executing.
func (b *Bridge) tryPanelCircuit(base string) (func(), bool) {
	b.circuitMu.Lock()
	h := b.circuits[base]
	if h.OpenedUntil == 0 {
		b.circuitMu.Unlock()
		return func() {}, true
	}
	if h.OpenedUntil > time.Now().UnixMilli() || h.ProbeInFlight {
		b.circuitMu.Unlock()
		return nil, false
	}
	h.ProbeInFlight = true
	h.ProbeID++
	id := h.ProbeID
	b.circuits[base] = h
	b.circuitMu.Unlock()
	return func() {
		b.circuitMu.Lock()
		current := b.circuits[base]
		if current.ProbeID == id {
			current.ProbeInFlight = false
			b.circuits[base] = current
		}
		b.circuitMu.Unlock()
	}, true
}

func (b *Bridge) acquirePanelCircuit(base string, cancel <-chan struct{}) (func(), bool) {
	for {
		select {
		case <-cancel:
			return nil, false
		default:
		}
		if release, ok := b.tryPanelCircuit(base); ok {
			return release, true
		}
		if b.PanelCircuitOpen(base) {
			return nil, false
		}
		timer := time.NewTimer(100 * time.Millisecond)
		select {
		case <-timer.C:
		case <-cancel:
			timer.Stop()
			return nil, false
		}
	}
}

func (b *Bridge) fetchPanelStatus(index int, base string) (map[string]any, error) {
	release, ok := b.tryPanelCircuit(base)
	if !ok {
		return nil, errPanelCircuitUnavailable
	}
	defer release()
	started := time.Now()
	list, err := b.farmFetch(index, http.MethodGet, "/api/accounts", nil)
	b.recordPanelCircuit(index, err, time.Since(started))
	return list, err
}

// Per-panel waiting never occupies a global slot, so a slow panel cannot block healthy peers.
type panelQueue struct {
	slots      chan struct{}
	references int
}

func (o *Operations) acquirePanelSlot(base string, cancel <-chan struct{}) (func(), bool) {
	o.slotMu.Lock()
	if o.panelSlots == nil {
		o.panelSlots = map[string]*panelQueue{}
	}
	q := o.panelSlots[base]
	if q == nil {
		q = &panelQueue{slots: make(chan struct{}, 2)}
		o.panelSlots[base] = q
	}
	q.references++
	o.slotMu.Unlock()
	unref := func() {
		o.slotMu.Lock()
		q.references--
		if q.references == 0 {
			delete(o.panelSlots, base)
		}
		o.slotMu.Unlock()
	}
	select {
	case q.slots <- struct{}{}:
	case <-cancel:
		unref()
		return nil, false
	}
	var once sync.Once
	return func() { once.Do(func() { <-q.slots; unref() }) }, true
}
