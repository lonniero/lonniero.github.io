/* Talk to Brain: a voice screen for Desk's voice agent (LiveKit). No CDN: LiveKit's client is bundled.
 * Two homes, one file:
 * - the corp magi page: config.js (window.BRAIN_VOICE) carries the LiveKit URL and short-lived tokens,
 *   refreshed by republishing. magi pages can't use the microphone, so tapping the orb opens the talk page.
 * - the talk page (TALK_PAGE, a plain https origin, so the microphone works): it gets the URL and a
 *   12 h token in the link's #fragment (never sent to the host), keeps them in this tab only, and starts. */
(function () {
  "use strict";
  const LK = window.LivekitClient;
  const TALK_PAGE = "https://lonniero.github.io/brain-talk/";
  const IS_TALK_PAGE = !window.BRAIN_VOICE;

  function callFromLink() {
    const h = new URLSearchParams(location.hash.slice(1));
    let c = null;
    if (h.get("t")) {
      c = { url: h.get("u"), token: h.get("t"), expires: Number(h.get("e")) || 0, go: h.get("go") === "1" };
      try { sessionStorage.setItem("brain-call", JSON.stringify(c)); } catch (e) { /* this tab only anyway */ }
      history.replaceState(null, "", location.pathname + location.search);  // the token leaves the address bar
    } else {
      try { c = JSON.parse(sessionStorage.getItem("brain-call") || "null"); } catch (e) { c = null; }
      if (c) c.go = false;  // a reload: wait for a tap
    }
    // only Brain's own LiveKit Cloud project (the page's CSP pins the exact host too)
    return c && /^wss:\/\/[a-z0-9-]+\.livekit\.cloud$/.test(c.url || "") ? c : null;
  }
  const CFG = window.BRAIN_VOICE || callFromLink() || {};
  const $ = (id) => document.getElementById(id);
  const app = $("app"), orb = $("orb"), hint = $("hint"), statusEl = $("status");
  const captions = $("captions"), notice = $("notice"), noticeText = $("notice-text");
  const typebar = $("typebar"), typed = $("typed");
  const muteBtn = $("mute"), kbBtn = $("keyboard"), stopBtn = $("stop"), talkBtn = $("talk");

  const LABELS = {
    idle: ["Ready", "Tap to start"],
    connecting: ["Connecting…", "Connecting…"],
    initializing: ["Starting…", "Getting Brain…"],
    listening: ["Listening", "Go ahead, I'm listening"],
    thinking: ["Thinking", "Thinking…"],
    speaking: ["Speaking", "Tap the orb or just talk to interrupt"],
    typing: ["Listening", "Type below; answers are spoken"],
    away: ["In the talk tab", "You're talking to Brain in the other tab"],
    ended: ["Ended", "Tap to start again"],
  };

  let room = null, agent = null, micOn = false, micBlocked = false, level = 0, raf = 0;
  let state = "idle", agentState = null, wakeLock = null;
  const segments = new Map();
  const repliedIds = new Set();

  function setState(s) {
    state = s;
    const shown = s === "listening" && !micOn ? "typing" : s;
    app.dataset.state = s;
    const [st, h] = LABELS[shown] || LABELS.idle;
    statusEl.textContent = st;
    hint.textContent = h;
    orb.setAttribute("aria-label", s === "idle" || s === "ended" ? "Start talking to Brain" : st);
  }

  function showNotice(text, withTalk) {
    noticeText.textContent = text;
    talkBtn.hidden = !withTalk || !CFG.talkToken || IS_TALK_PAGE;
    notice.hidden = false;
  }

  // ---- the talk page, for when this page can't use the microphone (magi pages never can) ----
  function micBlockedHere() {
    const pol = document.permissionsPolicy || document.featurePolicy;  // Chrome; elsewhere start() finds out
    try { return !!(pol && !pol.allowsFeature("microphone")); }
    catch (e) { return false; }
  }

  async function openTalkTab() {
    const url = TALK_PAGE + "#u=" + encodeURIComponent(CFG.url) + "&t=" + encodeURIComponent(CFG.talkToken) +
      "&e=" + encodeURIComponent(String(CFG.expires || 0)) + "&go=1";
    window.open(url, "_blank", "noopener");  // in the tap itself, so it isn't blocked as a pop-up
    if (room) await stop("away"); else setState("away");
    showNotice("Brain opened in a new tab so you can talk (allow the microphone there). Or type here instead.", true);
  }

  // ---- captions ---------------------------------------------------------------------------
  function addCaption(who, text, id) {
    let el = id ? segments.get(id) : null;
    if (!el) {
      el = document.createElement("p");
      el.className = "cap " + who;
      captions.appendChild(el);
      if (id) segments.set(id, el);
      const all = captions.querySelectorAll(".cap");
      all.forEach((c, i) => c.classList.toggle("old", i < all.length - 2));
      while (captions.children.length > 8) captions.removeChild(captions.firstChild);
    }
    el.textContent = text;
    captions.scrollTop = captions.scrollHeight;
    return el;
  }

  function myTrackSids() {
    const s = new Set();
    if (room) room.localParticipant.trackPublications.forEach((p, sid) => s.add(sid));
    return s;
  }

  async function onTranscription(reader, participantInfo) {
    const a = reader.info.attributes || {};
    const id = a["lk.segment_id"] || reader.info.id;
    const isUser = myTrackSids().has(a["lk.transcribed_track_id"]) ||
      (participantInfo && room && participantInfo.identity === room.localParticipant.identity);
    if (isUser) {
      const text = await reader.readAll();
      if (text.trim()) addCaption("user", text, "u-" + id);
      return;
    }
    let text = segments.has("a-" + id) ? segments.get("a-" + id).textContent : "";
    for await (const chunk of reader) {
      text += chunk;
      addCaption("agent", text, "a-" + id);
    }
  }

  // ---- level meter for the orb ------------------------------------------------------------
  function tick() {
    let target = 0;
    if (agentState === "speaking" && agent) target = Math.min(1, (agent.audioLevel || 0) * 3.2);
    else if (agentState === "listening" && micOn && room) target = Math.min(1, (room.localParticipant.audioLevel || 0) * 4);
    level += (target - level) * 0.35;
    orb.style.setProperty("--level", level.toFixed(3));
    raf = requestAnimationFrame(tick);
  }

  // ---- orders through pages.reply (used only when the agent's desk_path is "page") ----------
  function canReply() {
    return !!(window.pages && window.pages.reply) && window.parent !== window;
  }

  async function onReplyRpc(data) {
    let msg;
    try { msg = JSON.parse(data.payload); } catch (e) { return JSON.stringify({ ok: false, code: "bad_request" }); }
    if (repliedIds.has(msg.id)) return JSON.stringify({ ok: true, outcome: "already" });
    if (!canReply()) return JSON.stringify({ ok: false, code: "no_sdk" });
    try {
      const r = await window.pages.reply({ text: String(msg.text || ""), data: { source: "brain-voice", id: msg.id } });
      repliedIds.add(msg.id);
      return JSON.stringify({ ok: true, outcome: (r && r.outcome) || "queued" });
    } catch (e) {
      return JSON.stringify({ ok: false, code: (e && e.code) || "failed" });
    }
  }

  // ---- start / stop -----------------------------------------------------------------------
  function tokenFresh() { return CFG.token && (!CFG.expires || Date.now() < CFG.expires - 60000); }

  async function tryMic() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return "unsupported";
    try {
      if (document.featurePolicy && !document.featurePolicy.allowsFeature("microphone")) return "blocked";
    } catch (e) { /* ignore */ }
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      s.getTracks().forEach((t) => t.stop());
      return "ok";
    } catch (e) {
      return e && e.name === "NotFoundError" ? "none" : "blocked";
    }
  }

  async function start() {
    if (room) return;
    if (!LK || !CFG.url) {
      showNotice(IS_TALK_PAGE ? "Open this from your Brain page in magi: tap the orb there." :
        "This page is missing its LiveKit setup.", false);
      return;
    }
    if (!tokenFresh()) {
      showNotice(IS_TALK_PAGE ? "This call link has expired. Start again from your Brain page in magi." :
        "This link's sign-in has expired. Reload the page to get a fresh one.", false);
      return;
    }
    notice.hidden = true;
    setState("connecting");
    // the tap unlocks audio on iPhone; ask for the microphone in the same gesture
    const micPromise = tryMic();
    room = new LK.Room({ adaptiveStream: true, dynacast: true,
      audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    room.startAudio().catch(() => {});
    wire(room);
    try {
      await room.connect(CFG.url, CFG.token);
    } catch (e) {
      room = null;
      setState("idle");
      showNotice("Couldn't reach Brain's voice server. Check the connection and tap to try again.", false);
      return;
    }
    if (canReply()) {
      try {
        room.localParticipant.registerRpcMethod("brain.reply", onReplyRpc);
        await room.localParticipant.setAttributes({ "brain.reply": "pages" });
      } catch (e) { /* the agent falls back to magi */ }
    }
    const mic = await micPromise;
    micBlocked = mic !== "ok";
    if (!micBlocked) {
      try { await room.localParticipant.setMicrophoneEnabled(true); micOn = true; }
      catch (e) { micBlocked = true; }
    }
    muteBtn.hidden = micBlocked;
    kbBtn.hidden = false;
    stopBtn.hidden = false;
    if (micBlocked) {
      typebar.hidden = false;
      if (IS_TALK_PAGE) {
        showNotice(mic === "none"
          ? "No microphone found. Type below and Brain answers out loud."
          : "Allow the microphone for this page (the icon in the address bar), then end and tap the orb again. Or type below.", false);
      } else {
        showNotice(mic === "none"
          ? "No microphone found. Type below and Brain answers out loud, or talk in a new tab."
          : "This page can't use your microphone. Talk in a new tab, or type below and Brain answers out loud.", true);
      }
    }
    setState(agent ? (agentState || "listening") : "initializing");
    try { if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request("screen"); } catch (e) { /* not here */ }
    if (!raf) raf = requestAnimationFrame(tick);
  }

  async function stop(nextState) {
    const r = room;
    room = null; agent = null; agentState = null; micOn = false;
    if (r) { try { await r.disconnect(); } catch (e) { /* gone */ } }
    document.getElementById("audio").replaceChildren();
    if (wakeLock) { try { wakeLock.release(); } catch (e) { /* */ } wakeLock = null; }
    muteBtn.hidden = kbBtn.hidden = stopBtn.hidden = true;
    muteBtn.setAttribute("aria-pressed", "false");
    typebar.hidden = true;
    setState(nextState || "ended");
  }

  function wire(r) {
    const E = LK.RoomEvent;
    r.registerTextStreamHandler("lk.transcription", (reader, info) => { onTranscription(reader, info).catch(() => {}); });
    r.on(E.TrackSubscribed, (track, pub, participant) => {
      if (track.kind === LK.Track.Kind.Audio) {
        const el = track.attach();
        el.setAttribute("playsinline", "");
        document.getElementById("audio").appendChild(el);
      }
    });
    r.on(E.TrackUnsubscribed, (track) => track.detach().forEach((el) => el.remove()));
    const noteAgent = (p) => {
      if (p.isAgent || p.kind === LK.ParticipantKind.AGENT) {
        agent = p;
        agentState = p.attributes["lk.agent.state"] || "initializing";
        if (state !== "away") setState(agentState === "initializing" ? "initializing" : agentState);
      }
    };
    r.on(E.ParticipantConnected, noteAgent);
    r.on(E.Connected, () => r.remoteParticipants.forEach(noteAgent));
    r.on(E.ParticipantAttributesChanged, (changed, p) => {
      if (!(p.isAgent || p.kind === LK.ParticipantKind.AGENT)) return;
      agent = p;
      if (changed["lk.agent.state"]) {
        agentState = changed["lk.agent.state"];
        if (room && state !== "away") setState(agentState);
      }
    });
    r.on(E.ParticipantDisconnected, (p) => {
      if (agent && p.identity === agent.identity) { agent = null; agentState = null; if (room) setState("initializing"); }
    });
    r.on(E.AudioPlaybackStatusChanged, () => {
      if (!r.canPlaybackAudio) showNotice("Tap the orb to turn on Brain's voice.", false);
    });
    r.on(E.Disconnected, (reason) => {
      if (room === r) {
        const replaced = reason === LK.DisconnectReason.DUPLICATE_IDENTITY;
        stop(replaced ? "away" : "ended");
        if (replaced) showNotice("You joined from another tab or device, so this one stepped out.", false);
      }
    });
  }

  // ---- controls ---------------------------------------------------------------------------
  orb.addEventListener("click", async () => {
    if (!room && !IS_TALK_PAGE && micBlockedHere() && CFG.talkToken && tokenFresh()) return openTalkTab();
    if (!room) return start();
    if (room && !room.canPlaybackAudio) { room.startAudio().catch(() => {}); notice.hidden = true; return; }
    // tapping while it speaks cuts it off, like talking over it
    if (agentState === "speaking" && agent) {
      try { await room.localParticipant.performRpc({ destinationIdentity: agent.identity, method: "brain.interrupt", payload: "" }); } catch (e) { /* */ }
    }
  });
  stopBtn.addEventListener("click", () => stop("ended"));
  muteBtn.addEventListener("click", async () => {
    if (!room || micBlocked) return;
    micOn = !micOn;
    await room.localParticipant.setMicrophoneEnabled(micOn);
    muteBtn.setAttribute("aria-pressed", String(!micOn));
    muteBtn.setAttribute("aria-label", micOn ? "Mute microphone" : "Unmute microphone");
    setState(state);
  });
  kbBtn.addEventListener("click", () => { typebar.hidden = !typebar.hidden; if (!typebar.hidden) typed.focus(); });
  $("notice-type").addEventListener("click", async () => {
    notice.hidden = true;
    if (!room) await start();
    typebar.hidden = false;
    typed.focus();
  });
  typebar.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = typed.value.trim();
    if (!text) return;
    if (!room) await start();
    if (!room) return;
    typed.value = "";
    addCaption("user", text);
    try { await room.localParticipant.sendText(text, { topic: "lk.chat" }); }
    catch (err) { showNotice("That didn't send. Try again.", false); }
  });
  // Brain's own talk page, in a new tab: it can use the microphone. Same room, agent and captions.
  talkBtn.addEventListener("click", () => { openTalkTab(); });
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState === "visible" && wakeLock === null && room && navigator.wakeLock) {
      try { wakeLock = await navigator.wakeLock.request("screen"); } catch (e) { /* */ }
    }
  });

  setState("idle");
  if (IS_TALK_PAGE) {
    document.title = "Talk to Brain";
    if (CFG.go && tokenFresh()) start();             // opened from the Brain page: straight into the call
    else if (!CFG.url) showNotice("Open this from your Brain page in magi: tap the orb there.", false);
    else if (!tokenFresh()) showNotice("This call link has expired. Start again from your Brain page in magi.", false);
  } else if (!tokenFresh() && CFG.token) {
    showNotice("This link's sign-in has expired. Reload the page to get a fresh one.", false);
  }
})();
