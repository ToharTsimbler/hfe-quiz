const ANALYTICS_URL = "https://script.google.com/macros/s/AKfycbxCW_pFu4ZeEjBu-L5mwxwGguyrcSY9Fxz-WVg0XtpEY2fVQOnt9v2HE-skdspw0IGx7w/exec";

const USER_ID_KEY = "hfe_anon_user_id_v1";

function getAnonUserId() {
  let uid = localStorage.getItem(USER_ID_KEY);
  if (!uid) {
    uid = "u_" + Math.random().toString(36).slice(2, 10) + "_" + Date.now().toString(36);
    localStorage.setItem(USER_ID_KEY, uid);
  }
  return uid;
}

const STORAGE_KEY = "hfe_fsrs_state_v1";
const HEB = ["א", "ב", "ג", "ד"];
const SOURCE_LABELS = {
  relearn: "🔁 חזרה על טעות מהסשן",
  relearn_early: "🔁 חזרה מוקדמת על טעות",
  due_review: "🧠 שינון מרווח (Due)",
  new_core: "🆕 מושג חדש",
  new_ahead: "⏩ מושג חדש (הקדמה)",
  deadline_reinforce: "⚡ חיזוק מושג חלש",
  extra_new: "🚀 מושג חדש (בונוס)"
};

const Rating = { AGAIN: 1, HARD: 2, GOOD: 3, EASY: 4 };
const RatingName = { 1: "AGAIN", 2: "HARD", 3: "GOOD", 4: "EASY" };

function todayIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function daysBetween(isoA, isoB) {
  const a = new Date(isoA + "T00:00:00");
  const b = new Date(isoB + "T00:00:00");
  return Math.round((b - a) / 86400000);
}

function retrievability(dt, stability) {
  if (stability <= 0) return 0;
  if (dt <= 0) return 1;
  return Math.pow(1 + (19 / 81) * (dt / stability), -0.5);
}

function updateMemoryState(st, rating, currentDay) {
  if (st.reps === 0) {
    const initS = { 1: 0.5, 2: 0.75, 3: 2.5, 4: 5.0 };
    const initD = { 1: 7.5, 2: 6.5, 3: 5.0, 4: 3.5 };
    return {
      difficulty: initD[rating],
      stability: initS[rating],
      last_review_day: currentDay,
      reps: 1,
      lapses: rating === Rating.AGAIN ? 1 : 0
    };
  }
  const dt = Math.max(0, currentDay - st.last_review_day);
  const r = retrievability(dt, st.stability);
  let dDelta = { 1: 1.0, 2: 0.4, 3: -0.1, 4: -0.6 }[rating];
  const isSameDay = dt < 1.0;
  if (isSameDay && rating !== Rating.AGAIN) dDelta *= 0.5;
  const newD = Math.max(1.0, Math.min(10.0, st.difficulty + dDelta));

  let newS, newLapses;
  if (rating === Rating.AGAIN) {
    newS = Math.min(0.85, Math.max(0.5, st.stability * 0.25));
    newLapses = st.lapses + 1;
  } else if (isSameDay) {
    const cap = { 2: 1.03, 3: 1.12, 4: 1.18 }[rating];
    newS = Math.min(0.95, Math.max(0.6, st.stability * cap));
    newLapses = st.lapses;
  } else {
    const mult = { 2: 1.2, 3: 2.0, 4: 2.8 }[rating];
    const diffFactor = 0.65 + 0.07 * (10.0 - newD);
    const spacingBonus = 1.0 + (1.0 - r) * 0.8;
    const growth = Math.max(1.05, mult * diffFactor * spacingBonus);
    newS = st.stability * growth;
    newLapses = st.lapses;
  }
  return { difficulty: newD, stability: newS, last_review_day: currentDay, reps: st.reps + 1, lapses: newLapses };
}

function mapMcqToRating(isCorrect, conf, rtSec, baselineRt) {
  if (!isCorrect) return { rating: Rating.AGAIN, note: "" };
  if (conf === "guessed") return { rating: Rating.AGAIN, note: "🎲 ניחוש מוצלח לא נחשב זיכרון יציב — הוגדר לחזרה (AGAIN)" };
  if (conf === "unsure") return { rating: Rating.HARD, note: "🤔 ענית נכון אך בחוסר ביטחון — דורג כ-HARD לחיזוק" };
  if (rtSec > baselineRt * 1.8) return { rating: Rating.HARD, note: `🐢 שליפה איטית (${Math.round(rtSec)} שנ') — דורג כ-HARD` };
  if (rtSec < baselineRt * 0.6) return { rating: Rating.EASY, note: `⚡ שליפה מהירה (${Math.round(rtSec)} שנ') — דורג כ-EASY` };
  return { rating: Rating.GOOD, note: "" };
}

let ENGINE = null;
let ACTIVE_Q = null;

function defaultState() {
  const t = todayIso();
  return {
    config: {
      total_days: 30, daily_budget_sec: 1800, target_retention: 0.90,
      new_cutoff_ratio: 0.90, base_exposures_unseen: 5.0, lapse_safety_multiplier: 1.20,
      leech_lapse_threshold: 4, relearn_delay_sec: 180, review_budget_cap_ratio: 0.75,
      ema_sec_per_question: 35.0, ema_alpha: 0.15, start_date_iso: t, last_active_date_iso: t
    },
    runtime: {
      session_elapsed_sec: 0, relearn_queue: [], new_introduced_today: 0,
      daily_new_quota: 0, current_day: 1, last_concept_id: null,
      extra_time_mode: true, questions_answered_session: 0
    },
    memory: {},
    flagged_variants: {}
  };
}

function saveState() {
  const out = {
    config: ENGINE.config,
    runtime: ENGINE.runtime,
    memory: {},
    flagged_variants: ENGINE.flagged_variants
  };
  for (const c of Object.values(ENGINE.concepts)) {
    out.memory[c.concept_id] = {
      tier: c.tier,
      state: c.state,
      last_variant_id: c.last_variant_id,
      last_correct_display: c.last_correct_display ?? null
    };
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(out));
}

function estimateRemainingExposures(c, daysLeft) {
  if (c.state.reps === 0) return ENGINE.config.base_exposures_unseen;
  if (c.state.stability >= daysLeft) return 0.5;
  const needed = Math.ceil(Math.log(Math.max(1, daysLeft) / Math.max(0.5, c.state.stability)) / Math.log(1.85));
  return Math.max(1, needed * ENGINE.config.lapse_safety_multiplier);
}

function rebalanceCapacity() {
  const day = ENGINE.runtime.current_day;
  const daysLeft = Math.max(1, ENGINE.config.total_days - day + 1);
  const maxExposures = (daysLeft * ENGINE.config.daily_budget_sec) / Math.max(5, ENGINE.config.ema_sec_per_question);
  const all = Object.values(ENGINE.concepts);
  const active = all.filter(c => c.tier !== "leech");
  const leeches = all.filter(c => c.tier === "leech");

  active.sort((a, b) => {
    const sa = a.state.reps > 0 ? 1 : 0, sb = b.state.reps > 0 ? 1 : 0;
    if (sb !== sa) return sb - sa;
    if (b.importance_weight !== a.importance_weight) return b.importance_weight - a.importance_weight;
    return b.state.difficulty - a.state.difficulty;
  });

  let used = 0, totalAll = 0, core = 0, over = 0;
  for (const c of active) {
    const need = estimateRemainingExposures(c, daysLeft);
    totalAll += need;
    if (used + need <= maxExposures) { c.tier = "core"; used += need; core++; }
    else { c.tier = "overflow"; over++; }
  }
  const reqMin = (totalAll * ENGINE.config.ema_sec_per_question) / (daysLeft * 60);
  const util = totalAll / Math.max(1, maxExposures);
  const status = util > 1.05 ? "OVERLOAD" : util > 0.85 ? "TIGHT" : "OK";
  return { current_day: day, days_remaining: daysLeft, total: all.length, core, over, leech: leeches.length, req_min: reqMin.toFixed(1), status };
}

function getDueConcepts() {
  const day = ENGINE.runtime.current_day;
  const due = [];
  for (const c of Object.values(ENGINE.concepts)) {
    if (c.tier === "leech" || c.state.reps === 0) continue;
    const rNow = retrievability(day - c.state.last_review_day, c.state.stability);
    if (rNow <= ENGINE.config.target_retention + 1e-6) due.push(c);
  }
  due.sort((a, b) => {
    const score = c => {
      const rNow = retrievability(Math.max(0, day - c.state.last_review_day), c.state.stability);
      const rEnd = retrievability(Math.max(0.1, ENGINE.config.total_days - c.state.last_review_day), c.state.stability);
      return c.importance_weight * (1 - rNow) * (1 - rEnd);
    };
    return score(b) - score(a);
  });
  return due;
}

function recomputeDailyQuota() {
  const day = ENGINE.runtime.current_day;
  const daysLeft = Math.max(1, ENGINE.config.total_days - day + 1);
  const unseen = Object.values(ENGINE.concepts).filter(c => c.tier !== "leech" && c.state.reps === 0).length;
  const totalStart = unseen + ENGINE.runtime.new_introduced_today;
  ENGINE.runtime.daily_new_quota = Math.max(10, Math.ceil(totalStart / daysLeft));
}

function syncCalendarDay() {
  const t = todayIso();
  const computedDay = Math.max(1, daysBetween(ENGINE.config.start_date_iso, t) + 1);
  if (t !== ENGINE.config.last_active_date_iso) {
    ENGINE.config.last_active_date_iso = t;
    ENGINE.runtime.current_day = computedDay;
    ENGINE.runtime.session_elapsed_sec = 0;
    ENGINE.runtime.relearn_queue = [];
    ENGINE.runtime.new_introduced_today = 0;
    ENGINE.runtime.last_concept_id = null;
    ENGINE.runtime.questions_answered_session = 0;
  } else {
    ENGINE.runtime.current_day = computedDay;
  }
  const rep = rebalanceCapacity();
  recomputeDailyQuota();
  updateStatusPill(rep);
  saveState();
  return rep;
}

function isOrderDependent(options) {
  const orderPattern = /(כל התשובות|כל הטענות|כל ההיגדים|אף תשובה|אף אחת|אף אחד מה|אף לא אחד|תשובות\s+[א-ד]|היגדים\s+[א-ד]|טענות\s+[א-ד]|סעיפים\s+[א-ד]|[א-ד]['׳]?\s*ו[-־]?[א-ד]['׳]?|[א-ד]['׳]?\s*[-–]\s*[א-ד]['׳]?|לעיל|הקודמות|all of the above|none of the above|both\s+[a-d])/i;
  return options.some(opt => orderPattern.test(String(opt || "")));
}

function pickVariant(c) {
  const pool = c.variants.filter(v => v.variant_id !== c.last_variant_id);
  const chosen = (pool.length ? pool : c.variants)[Math.floor(Math.random() * (pool.length || c.variants.length))];
  c.last_variant_id = chosen.variant_id;

  const opts = chosen.options.map((text, origIdx) => ({ origIdx, text }));

  if (!isOrderDependent(chosen.options)) {
    const prevCorrectPos = c.last_correct_display;
    let attempts = 0;
    do {
      for (let i = opts.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [opts[i], opts[j]] = [opts[j], opts[i]];
      }
      attempts++;
    } while (
      prevCorrectPos !== null &&
      prevCorrectPos !== undefined &&
      opts.length > 1 &&
      opts.findIndex(o => o.origIdx === chosen.correct_index) === prevCorrectPos &&
      attempts < 10
    );
  }

  c.last_correct_display = opts.findIndex(o => o.origIdx === chosen.correct_index);
  return { variant: chosen, shuffled: opts };
}

function emit(c, source) {
  ENGINE.runtime.last_concept_id = c.concept_id;
  const { variant, shuffled } = pickVariant(c);
  return { concept: c, variant, shuffled, source };
}

function getNextQuestion() {
  const rt = ENGINE.runtime;
  const allActive = Object.values(ENGINE.concepts).filter(c => c.tier !== "leech");
  if (!allActive.length) return null;

  // 1. חזרה על טעות שהבשילה בסשן הנוכחי
  for (let i = 0; i < rt.relearn_queue.length; i++) {
    const [cid, unlockT] = rt.relearn_queue[i];
    if (rt.session_elapsed_sec >= unlockT && cid !== rt.last_concept_id) {
      rt.relearn_queue.splice(i, 1);
      const c = ENGINE.concepts[cid];
      if (c && c.tier !== "leech") return emit(c, "relearn");
    }
  }

  const unseen = allActive
    .filter(c => c.state.reps === 0)
    .sort((a, b) => (b.importance_weight - a.importance_weight) || (Math.random() - 0.5));

  const due = getDueConcepts();

  // 2. שילוב יציב של מושגים חדשים (~1 מכל 3 שאלות) כדי לכסות ~300 מושגים בחודש ב-30 שאלות ביום
  const qCount = rt.questions_answered_session || 0;
  const shouldInjectNew = unseen.length > 0 && (qCount % 3 === 0 || !due.length);
  if (shouldInjectNew) {
    rt.new_introduced_today++;
    return emit(unseen[0], "new_core");
  }

  // 3. חזרות מרווחות (Due)
  if (due.length) {
    const pick = due.find(c => c.concept_id !== rt.last_concept_id) || due[0];
    return emit(pick, "due_review");
  }

  // 4. אם אין Due — משיך עם חדשים
  if (unseen.length) {
    rt.new_introduced_today++;
    return emit(unseen[0], "new_ahead");
  }

  // 5. חזרה מוקדמת על טעויות מהתור
  for (let i = 0; i < rt.relearn_queue.length; i++) {
    const [cid] = rt.relearn_queue[i];
    if (cid !== rt.last_concept_id) {
      rt.relearn_queue.splice(i, 1);
      const c = ENGINE.concepts[cid];
      if (c && c.tier !== "leech") return emit(c, "relearn_early");
    }
  }

  // 6. מצב אינסופי: שולף תמיד את המושג החלש ביותר (יציבות נמוכה ביותר) בלופ
  const fallbackPool = allActive.filter(c => c.concept_id !== rt.last_concept_id);
  const pool = fallbackPool.length ? fallbackPool : allActive;
  pool.sort((a, b) => a.state.stability - b.state.stability);
  const topSlice = pool.slice(0, Math.min(5, pool.length));
  const chosen = topSlice[Math.floor(Math.random() * topSlice.length)];
  return emit(chosen, "deadline_reinforce");
}

function updateStatusPill(rep) {
  const pill = document.getElementById("statusPill");
  pill.className = `pill ${rep.status}`;
  const seenCount = Object.values(ENGINE.concepts).filter(c => c.state.reps > 0).length;
  pill.textContent = `נלמדו ${seenCount}/${rep.total} • יום ${rep.current_day}`;
}

function esc(s) {
  return String(s || "").replace(/[&<>"']/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

function renderNextQuestion() {
  syncCalendarDay();
  const nxt = getNextQuestion();
  const el = document.getElementById("view-study");

  if (!nxt) {
    ACTIVE_Q = null;
    el.innerHTML = `<div class="card"><h2>אין שאלות זמינות במאגר.</h2></div>`;
    return;
  }

  ACTIVE_Q = { ...nxt, sentTs: performance.now(), answered: false };
  const c = nxt.concept;
  const stars = "⭐".repeat(Math.round(c.importance_weight));
  const memTag = c.state.reps > 0 ? `יציבות: ${c.state.stability.toFixed(1)} ימים` : "מושג חדש";

  el.innerHTML = `
    <div class="card">
      <div class="meta">
        <span>${SOURCE_LABELS[nxt.source] || "תרגול"}</span>
        <span>${memTag}</span>
      </div>
      <div class="meta">
        <span>📚 <b>${esc(c.topic)}</b></span>
        <span>${stars}</span>
      </div>
      <div class="prompt">${esc(nxt.variant.prompt)}</div>
      <ul class="opt-list" id="optList">
        ${nxt.shuffled.map((o, i) => `<li class="opt-item" id="opt-${i}"><b>${HEB[i]}.</b> ${esc(o.text)}</li>`).join("")}
      </ul>
      <div id="controls">
        <div class="btn-row">
          ${[0,1,2,3].map(i => `<button class="btn-conf" onclick="answer(${i}, 'confident')">✅ ${HEB[i]}</button>`).join("")}
        </div>
        <div class="btn-row">
          ${[0,1,2,3].map(i => `<button class="btn-unsure" onclick="answer(${i}, 'unsure')">🤔 ${HEB[i]}</button>`).join("")}
        </div>
        <div class="btn-row-2">
          <button onclick="answer(-1, 'guessed')">🎲 ניחשתי</button>
          <button class="btn-danger" onclick="flagCurrent()">🚩 הסתר שאלה</button>
        </div>
      </div>
      <div id="feedbackBox" class="feedback hidden"></div>
    </div>`;
}

function answer(displayIdx, conf) {
  if (!ACTIVE_Q || ACTIVE_Q.answered) return;
  ACTIVE_Q.answered = true;

  const rtSec = Math.max(2.5, Math.min(180, (performance.now() - ACTIVE_Q.sentTs) / 1000));
  const c = ACTIVE_Q.concept;
  const v = ACTIVE_Q.variant;
  const correctOrig = v.correct_index;
  const correctDisplay = ACTIVE_Q.shuffled.findIndex(o => o.origIdx === correctOrig);
  const origChoice = displayIdx >= 0 ? ACTIVE_Q.shuffled[displayIdx].origIdx : -1;
  const isCorrect = displayIdx >= 0 && origChoice === correctOrig;

  ENGINE.runtime.session_elapsed_sec += rtSec;
  ENGINE.runtime.questions_answered_session = (ENGINE.runtime.questions_answered_session || 0) + 1;
  ENGINE.config.ema_sec_per_question = (1 - ENGINE.config.ema_alpha) * ENGINE.config.ema_sec_per_question + ENGINE.config.ema_alpha * rtSec;

  const { rating, note } = mapMcqToRating(isCorrect, conf, rtSec, ENGINE.config.ema_sec_per_question);
  c.state = updateMemoryState(c.state, rating, ENGINE.runtime.current_day);
  ENGINE.runtime.relearn_queue = ENGINE.runtime.relearn_queue.filter(x => x[0] !== c.concept_id);

  let leechMsg = "";
  if (rating === Rating.AGAIN) {
    if (c.state.lapses >= ENGINE.config.leech_lapse_threshold) {
      c.tier = "leech";
      leechMsg = `<div style="color:#fca5a5;margin-top:6px;">🧱 המושג הוקפא כ-LEECH! חזור לשקופית (${esc(c.source_slide_ref)}) ושחרר בלשונית "מוקפאים".</div>`;
    } else {
      ENGINE.runtime.relearn_queue.push([c.concept_id, ENGINE.runtime.session_elapsed_sec + ENGINE.config.relearn_delay_sec]);
    }
  }
  saveState();

  if (ANALYTICS_URL && ANALYTICS_URL.startsWith("http")) {
    fetch(ANALYTICS_URL, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({
        user_id: getAnonUserId(),
        topic: c.topic,
        concept_id: c.concept_id,
        is_correct: isCorrect,
        rating: RatingName[rating],
        rt_sec: Number(rtSec.toFixed(1))
      })
    }).catch(() => {});
  }

  document.getElementById(`opt-${correctDisplay}`)?.classList.add("correct");
  if (displayIdx >= 0 && !isCorrect) document.getElementById(`opt-${displayIdx}`)?.classList.add("wrong");
  document.getElementById("controls").classList.add("hidden");

  const expls = v.explanations || {};
  const fallback = Object.values(expls).find(Boolean) || "";
  const chosenExpl = expls[String(origChoice)] || "";
  const correctExpl = expls[String(correctOrig)] || "";
  const explText = (!isCorrect && chosenExpl) ? chosenExpl : (correctExpl || chosenExpl || fallback);

  const verdict = displayIdx < 0
    ? `🎲 סומן כניחוש — הנכונה: <b>${HEB[correctDisplay]}</b>`
    : (isCorrect ? `✅ נכון! (${HEB[displayIdx]})` : `❌ טעות (בחרת ${HEB[displayIdx]}, הנכונה: <b>${HEB[correctDisplay]}</b>)`);

  const fb = document.getElementById("feedbackBox");
  fb.classList.remove("hidden");
  fb.innerHTML = `
    <div><b>${verdict}</b> | דירוג: <b>${RatingName[rating]}</b> (${rtSec.toFixed(1)} שנ')</div>
    ${explText ? `<div style="margin-top:6px;">💡 ${esc(explText)}</div>` : ""}
    <div style="margin-top:6px;color:var(--muted);font-size:0.84rem;">📎 ${esc(c.source_slide_ref)} | יציבות: <b>${c.state.stability.toFixed(1)} ימים</b> | נענו היום: ${ENGINE.runtime.questions_answered_session}</div>
    ${note ? `<div style="margin-top:6px;color:#fde047;">${esc(note)}</div>` : ""}
    ${leechMsg}
    <button class="btn-next" onclick="renderNextQuestion()">▶️ מוכן לשאלה הבאה</button>`;
}

function flagCurrent() {
  if (!ACTIVE_Q) return;
  const c = ACTIVE_Q.concept, vid = ACTIVE_Q.variant.variant_id;
  ENGINE.flagged_variants[vid] = true;
  if (c.state.reps === 0 && ENGINE.runtime.new_introduced_today > 0) ENGINE.runtime.new_introduced_today--;
  c.variants = c.variants.filter(v => v.variant_id !== vid);
  if (!c.variants.length) delete ENGINE.concepts[c.concept_id];
  saveState();
  renderNextQuestion();
}

function enableExtraMode() {
  ENGINE.runtime.extra_time_mode = true;
  saveState();
  renderNextQuestion();
}

function renderStats() {
  const rep = syncCalendarDay();
  const byTopic = {};
  for (const c of Object.values(ENGINE.concepts)) {
    const t = (byTopic[c.topic] ||= { total: 0, seen: 0, stab: 0, core: 0, over: 0, leech: 0 });
    t.total++; t[c.tier === "core" ? "core" : c.tier === "overflow" ? "over" : "leech"]++;
    if (c.state.reps > 0) { t.seen++; t.stab += c.state.stability; }
  }
  document.getElementById("view-stats").innerHTML = `
    <div class="card">
      <h3>📊 דוח היתכנות (יום ${rep.current_day}/${ENGINE.config.total_days})</h3>
      <div class="stat-row"><span>סטטוס תקציב</span><b>${rep.status}</b></div>
      <div class="stat-row"><span>מושגים פעילים (CORE / OVERFLOW / LEECH)</span><b>${rep.core} / ${rep.over} / ${rep.leech}</b></div>
      <div class="stat-row"><span>קצב ממוצע (EMA)</span><b>${ENGINE.config.ema_sec_per_question.toFixed(1)} שנ'</b></div>
      <div class="stat-row"><span>זמן יומי נדרש לכיסוי מלא</span><b>${rep.req_min} דק'</b></div>
    </div>
    <div class="card">
      <h3>📚 לפי נושאים</h3>
      ${Object.entries(byTopic).map(([topic, d]) => `
        <div class="stat-row">
          <span>${esc(topic)}</span>
          <span>נלמדו ${d.seen}/${d.total} (יציבות: ${d.seen ? (d.stab / d.seen).toFixed(1) : "0.0"} ימים)</span>
        </div>`).join("")}
    </div>`;
}

function renderLeeches() {
  const leeches = Object.values(ENGINE.concepts).filter(c => c.tier === "leech");
  const el = document.getElementById("view-leeches");
  if (!leeches.length) {
    el.innerHTML = `<div class="card">✅ אין כרגע מושגים מוקפאים (LEECH).</div>`;
    return;
  }
  el.innerHTML = `<div class="card"><h3>🧱 מושגים מוקפאים (${leeches.length})</h3>` +
    leeches.map(c => `
      <div class="stat-row" style="align-items:center;">
        <div><b>${esc(c.topic)}</b><br/><small style="color:var(--muted)">📎 ${esc(c.source_slide_ref)}</small></div>
        <button onclick="unleech('${c.concept_id}')">🔓 שחרר</button>
      </div>`).join("") + `</div>`;
}

function unleech(cid) {
  const c = ENGINE.concepts[cid];
  if (!c) return;
  c.tier = "core";
  c.state.lapses = Math.max(0, ENGINE.config.leech_lapse_threshold - 2);
  c.state.stability = 0.5;
  syncCalendarDay();
  renderLeeches();
}

function renderSettings() {
  const cfg = ENGINE.config;
  document.getElementById("view-settings").innerHTML = `
    <div class="card">
      <h3>⚙️ הגדרות תכנון</h3>
      <div class="stat-row" style="align-items:center;">
        <span>תקציב יומי (דקות)</span>
        <input id="inpBudget" type="number" min="5" max="180" value="${Math.round(cfg.daily_budget_sec / 60)}" />
      </div>
      <div class="stat-row" style="align-items:center;">
        <span>סה"כ ימים למבחן</span>
        <input id="inpDays" type="number" min="3" max="180" value="${cfg.total_days}" />
      </div>
      <button class="btn-next" onclick="applySettings()">שמור וחשב מחדש</button>
    </div>
    <div class="card">
      <h3>💾 גיבוי ושחזור התקדמות</h3>
      <p style="font-size:0.85rem;color:var(--muted);margin-top:0;">שומר את כל היסטוריית ה-FSRS שלך לקובץ JSON כדי להעביר בין טלפון למחשב.</p>
      <div class="btn-row-2">
        <button onclick="exportBackup()">⬇️ הורד גיבוי</button>
        <button onclick="document.getElementById('fileImport').click()">⬆️ שחזר מגיבוי</button>
      </div>
      <input id="fileImport" type="file" accept=".json" class="hidden" onchange="importBackup(event)" />
    </div>`;
}

function applySettings() {
  const mins = Math.max(5, parseInt(document.getElementById("inpBudget").value, 10) || 30);
  const days = Math.max(3, parseInt(document.getElementById("inpDays").value, 10) || 30);
  ENGINE.config.daily_budget_sec = mins * 60;
  ENGINE.config.total_days = days;
  syncCalendarDay();
  alert("✅ ההגדרות עודכנו וחושבו מחדש.");
}

function exportBackup() {
  const blob = new Blob([localStorage.getItem(STORAGE_KEY) || "{}"], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `hfe_backup_${todayIso()}.json`;
  a.click();
}

function importBackup(ev) {
  const file = ev.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      JSON.parse(reader.result);
      localStorage.setItem(STORAGE_KEY, reader.result);
      location.reload();
    } catch { alert("❌ קובץ גיבוי לא תקין."); }
  };
  reader.readAsText(file);
}

function switchTab(name) {
  for (const t of ["study", "stats", "leeches", "settings"]) {
    document.getElementById(`view-${t}`).classList.toggle("hidden", t !== name);
    document.getElementById(`tab-${t}`).classList.toggle("active", t === name);
  }
  if (name === "stats") renderStats();
  if (name === "leeches") renderLeeches();
  if (name === "settings") renderSettings();
}

async function init() {
  const resp = await fetch("questions.json?v=" + Date.now(), { cache: "no-store" });
  const rawConcepts = await resp.json();
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null") || defaultState();

  ENGINE = {
    config: { ...defaultState().config, ...(saved.config || {}) },
    runtime: { ...defaultState().runtime, ...(saved.runtime || {}) },
    flagged_variants: saved.flagged_variants || {},
    concepts: {}
  };

  for (const c of rawConcepts) {
    const validVars = c.variants.filter(v => !ENGINE.flagged_variants[v.variant_id]);
    if (!validVars.length) continue;
    const prev = (saved.memory || {})[c.concept_id];
    ENGINE.concepts[c.concept_id] = {
      ...c,
      variants: validVars,
      tier: prev ? prev.tier : "core",
      state: prev ? prev.state : { difficulty: 5.0, stability: 0.0, last_review_day: -1.0, reps: 0, lapses: 0 },
      last_variant_id: prev ? prev.last_variant_id : null,
      last_correct_display: prev ? (prev.last_correct_display ?? null) : null
    };
  }
  renderNextQuestion();
}

init().catch(err => {
  document.getElementById("view-study").innerHTML = `<div class="card">❌ שגיאה בטעינת questions.json: ${esc(err.message)}</div>`;
});
