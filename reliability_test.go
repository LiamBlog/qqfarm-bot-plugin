package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func routedFailoverBridge(t *testing.T, primary, backup string) *Bridge {
	t.Helper()
	b := opsTestBridge(t)
	t.Cleanup(func() {
		for _, task := range b.ops.Tasks() {
			_ = b.ops.Cancel(task.ID)
		}
		b.ops.workers.Wait()
	})
	b.ipc = liveTestIPC(t)
	f := b.cfg.Get()
	f.PanelStrategy = "primary_backup"
	f.Panels = []Panel{{Label: "Primary", BaseURL: primary, Token: "primary-test-token", AuthMode: "token", Priority: 1}, {Label: "Backup", BaseURL: backup, Token: "backup-test-token", AuthMode: "token", Priority: 2}}
	if err := b.cfg.Set(f); err != nil {
		t.Fatal(err)
	}
	r := b.ops.Routing()
	r.Accounts["10001:0"] = AccountPolicy{Targets: []string{primary, backup}}
	if err := b.ops.SetRouting(r); err != nil {
		t.Fatal(err)
	}
	return b
}

func TestAutomaticTaskFailsOverImmediatelyAfterDefiniteFailure(t *testing.T) {
	var backupPosts atomic.Int32
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(400)
		io.WriteString(w, `{"ok":false,"error":"definite rejection"}`)
	}))
	defer primary.Close()
	backup := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			backupPosts.Add(1)
		}
		io.WriteString(w, `{"ok":true,"data":{"accounts":[]}}`)
	}))
	defer backup.Close()
	b := routedFailoverBridge(t, primary.URL, backup.URL)
	id, err := b.ops.Enqueue(Bot{SelfID: 10001, ProtocolID: 0}, primary.URL, "automatic", 0)
	if err != nil {
		t.Fatal(err)
	}
	task := awaitTask(t, b.ops, id, "succeeded")
	if task.PanelURL != backup.URL || task.Failovers != 1 || task.Attempt != 2 || backupPosts.Load() != 1 {
		t.Fatalf("bad failover: %+v posts=%d", task, backupPosts.Load())
	}
}

func TestFailoverNeverReplaysUncertainOrPartiallyCompletedWrite(t *testing.T) {
	for _, partial := range []bool{false, true} {
		t.Run(fmt.Sprint(partial), func(t *testing.T) {
			var primaryWrites, backupWrites atomic.Int32
			primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodGet {
					if partial {
						io.WriteString(w, `{"ok":true,"data":{"accounts":[{"id":"one","uin":"10001","code":"old","running":false}]}}`)
					} else {
						io.WriteString(w, `{"ok":true,"data":{"accounts":[]}}`)
					}
					return
				}
				if r.URL.Path == "/api/accounts" {
					primaryWrites.Add(1)
				}
				if partial {
					if r.URL.Path == "/api/accounts" {
						io.WriteString(w, `{"ok":true}`)
					} else {
						w.WriteHeader(400)
						io.WriteString(w, `{"ok":false,"error":"start rejected"}`)
					}
					return
				}
				c, _, err := w.(http.Hijacker).Hijack()
				if err == nil {
					c.Close()
				}
			}))
			defer primary.Close()
			backup := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPost {
					backupWrites.Add(1)
				}
				io.WriteString(w, `{"ok":true,"data":{"accounts":[]}}`)
			}))
			defer backup.Close()
			b := routedFailoverBridge(t, primary.URL, backup.URL)
			id, _ := b.ops.Enqueue(Bot{SelfID: 10001}, primary.URL, "automatic", 0)
			task := awaitTask(t, b.ops, id, "interrupted")
			if primaryWrites.Load() != 1 || backupWrites.Load() != 0 || task.Failovers != 0 {
				t.Fatalf("unsafe replay: %+v primary=%d backup=%d", task, primaryWrites.Load(), backupWrites.Load())
			}
		})
	}
}

func TestFailoverHonorsManualTargetsAndAccountRoute(t *testing.T) {
	for _, manual := range []bool{false, true} {
		t.Run(fmt.Sprint(manual), func(t *testing.T) {
			primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(400)
				io.WriteString(w, `{"ok":false,"error":"rejected"}`)
			}))
			defer primary.Close()
			var otherCalls atomic.Int32
			backup := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				otherCalls.Add(1)
				io.WriteString(w, `{"ok":true,"data":{"accounts":[]}}`)
			}))
			defer backup.Close()
			b := routedFailoverBridge(t, primary.URL, backup.URL)
			source := "manual"
			if !manual {
				source = "automatic"
				r := b.ops.Routing()
				r.Accounts["10001:0"] = AccountPolicy{Targets: []string{primary.URL}}
				if err := b.ops.SetRouting(r); err != nil {
					t.Fatal(err)
				}
			}
			id, _ := b.ops.Enqueue(Bot{SelfID: 10001}, primary.URL, source, 0)
			task := awaitTask(t, b.ops, id, "retry_wait")
			if task.PanelURL != primary.URL || task.Failovers != 0 || otherCalls.Load() != 0 {
				t.Fatalf("target escaped explicit route: %+v calls=%d", task, otherCalls.Load())
			}
			if err := b.ops.Cancel(id); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestHalfOpenAllowsOnlyOneRecoveryProbe(t *testing.T) {
	b := opsTestBridge(t)
	base := b.Panels()[0].BaseURL
	b.circuits = map[string]panelCircuit{base: {Failures: 5, OpenedUntil: time.Now().Add(-time.Second).UnixMilli()}}
	var winners, attempted atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	releaseAll := make(chan struct{})
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			release, ok := b.tryPanelCircuit(base)
			if ok {
				winners.Add(1)
			}
			attempted.Add(1)
			if ok {
				<-releaseAll
				release()
			}
		}()
	}
	close(start)
	deadline := time.Now().Add(time.Second)
	for attempted.Load() < 32 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	close(releaseAll)
	wg.Wait()
	if winners.Load() != 1 {
		t.Fatalf("recovery probe count=%d", winners.Load())
	}
	b.recordPanelCircuit(0, nil, time.Millisecond)
	if b.panelCircuitInfo(base).OpenedUntil != 0 {
		t.Fatal("successful probe did not close circuit")
	}
	for i := 0; i < 3; i++ {
		release, ok := b.tryPanelCircuit(base)
		if !ok {
			t.Fatal("healthy traffic blocked")
		}
		release()
	}
}

func TestHalfOpenFailureRestartsCooldownAndWaitCanCancel(t *testing.T) {
	b := opsTestBridge(t)
	base := b.Panels()[0].BaseURL
	b.circuits = map[string]panelCircuit{base: {Failures: 5, OpenedUntil: time.Now().Add(-time.Second).UnixMilli()}}
	release, ok := b.tryPanelCircuit(base)
	if !ok {
		t.Fatal("missing recovery probe")
	}
	defer release()
	cancel := make(chan struct{})
	done := make(chan bool, 1)
	go func() {
		r, ok := b.acquirePanelCircuit(base, cancel)
		if r != nil {
			r()
		}
		done <- ok
	}()
	close(cancel)
	select {
	case ok := <-done:
		if ok {
			t.Fatal("canceled waiter entered")
		}
	case <-time.After(time.Second):
		t.Fatal("probe waiter leaked")
	}
	b.recordPanelCircuit(0, fmt.Errorf("still unavailable"), time.Millisecond)
	if !b.PanelCircuitOpen(base) || b.panelCircuitInfo(base).ProbeInFlight {
		t.Fatal("failed probe did not reopen and release")
	}
}

func TestStatusPollingRespectsOpenCircuitButManualDetectionCanRecover(t *testing.T) {
	var reads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reads.Add(1)
		io.WriteString(w, `{"ok":true,"data":{"accounts":[]}}`)
	}))
	defer server.Close()
	b := opsTestBridge(t)
	f := b.cfg.Get()
	f.Panels = f.Panels[:1]
	f.Panels[0].BaseURL = server.URL
	if err := b.cfg.Set(f); err != nil {
		t.Fatal(err)
	}
	b.circuits = map[string]panelCircuit{server.URL: {Failures: 5, OpenedUntil: time.Now().Add(time.Hour).UnixMilli()}}
	b.PanelStatus()
	if reads.Load() != 0 {
		t.Fatal("background polling bypassed open circuit")
	}
	if _, err := b.TestPanel(0); err != nil {
		t.Fatal(err)
	}
	if reads.Load() != 1 || b.PanelCircuitOpen(server.URL) {
		t.Fatal("manual recovery did not release circuit")
	}
}

func TestRetryJitterIsBoundedAndLeavesZeroUnchanged(t *testing.T) {
	if retryDelay(0) != 0 || retryDelay(-time.Second) != 0 {
		t.Fatal("invalid delay")
	}
	for _, base := range []time.Duration{time.Nanosecond, 30 * time.Second, 2 * time.Minute, 5 * time.Minute} {
		for i := 0; i < 100; i++ {
			d := retryDelay(base)
			span := base / 5
			if d < base-span || d > base+span {
				t.Fatalf("jitter %v outside bounds for %v", d, base)
			}
		}
	}
}

func TestPerPanelTaskConcurrencyDoesNotBlockHealthyPeers(t *testing.T) {
	var inFlight, maximum atomic.Int32
	entered := make(chan struct{}, 16)
	release := make(chan struct{})
	var closeOnce sync.Once
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			n := inFlight.Add(1)
			entered <- struct{}{}
			for {
				old := maximum.Load()
				if n <= old || maximum.CompareAndSwap(old, n) {
					break
				}
			}
			<-release
			inFlight.Add(-1)
		}
		io.WriteString(w, `{"ok":true,"data":{"accounts":[]}}`)
	}))
	defer slow.Close()
	defer closeOnce.Do(func() { close(release) })
	fast := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, `{"ok":true,"data":{"accounts":[]}}`) }))
	defer fast.Close()
	b := routedFailoverBridge(t, slow.URL, fast.URL)
	b.ops.SetConcurrency(8)
	for i := int64(0); i < 8; i++ {
		if _, err := b.ops.Enqueue(Bot{SelfID: 20000 + i}, slow.URL, "manual", 0); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 2; i++ {
		select {
		case <-entered:
		case <-time.After(time.Second):
			t.Fatal("slow panel tasks did not enter")
		}
	}
	fastID, err := b.ops.Enqueue(Bot{SelfID: 30000}, fast.URL, "manual", 0)
	if err != nil {
		t.Fatal(err)
	}
	awaitTask(t, b.ops, fastID, "succeeded")
	if maximum.Load() > 2 {
		t.Fatalf("per-panel concurrency=%d", maximum.Load())
	}
	closeOnce.Do(func() { close(release) })
	b.ops.workers.Wait()
	b.ops.slotMu.Lock()
	remaining := len(b.ops.panelSlots)
	b.ops.slotMu.Unlock()
	if remaining != 0 {
		t.Fatalf("idle panel slots leaked: %d", remaining)
	}
}

func TestPrimaryBackupDeduplicatesAutomaticTasksAcrossDestinations(t *testing.T) {
	b := routedFailoverBridge(t, "http://primary.test", "http://backup.test")
	first, err := b.ops.Enqueue(Bot{SelfID: 10001}, "http://primary.test", "automatic", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	second, err := b.ops.Enqueue(Bot{SelfID: 10001}, "http://backup.test", "automatic", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if first != second {
		t.Fatal("same automatic account received parallel primary/backup tasks")
	}
	_ = b.ops.Cancel(first)
}
