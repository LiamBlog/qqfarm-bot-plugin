package main

import "testing"

func TestFarmDestinationsByQQAndPanel(t *testing.T) {
	pc := Bot{SelfID: 10001, Online: true}
	pc.Protocol.Platform = "PC"
	pc.Protocol.Type = "Linux"
	pc.Protocol.ID = 2
	pc.normalize()
	pad := Bot{SelfID: 10001, Platform: "Android", Online: true, ProtocolID: 0}
	other := Bot{SelfID: 10002, Platform: "OfficialBot", Online: true}
	bots := farmCandidates([]Bot{pc, other, pad})
	if len(bots) != 2 || bots[0].ProtocolID != 0 {
		t.Fatal("protocol priority", bots)
	}
	seen := farmDestinations{}
	if !seen.claim(pad, "a") || seen.claim(pc, "a") || !seen.claim(pc, "b") {
		t.Fatal("routing or deduplication")
	}
	pad.Online = false
	if got := farmCandidates([]Bot{pad, pc}); len(got) != 1 || got[0].ProtocolID != 2 {
		t.Fatal("Linux only", got)
	}
}
