/**
 * Gesundheitscockpit – Empfänger für Health Auto Export (REST API)
 * ---------------------------------------------------------------
 * Nimmt die JSON-Daten von Health Auto Export entgegen und schreibt sie in Firestore:
 *   users/{UID}/health/{JJJJ-MM-TT}  → Schlaf, Ruhepuls, HRV, Gewicht, Blutdruck-Messungen
 *   users/{UID}/dienste/{JJJJ-MM-TT} → Dienste aus dem Kalender „Veronika und Johannes“ (Nacht/Spät/Tag/Früh)
 *   users/{UID}/training/{JJJJ-MM-TT}→ Trainingslast, CTL/ATL/TSB und Aktivitäten (von Analytics gesendet)
 *   users/{UID}/tage/{JJJJ-MM-TT}    → füllt Gewicht und Blutdruck morgens/abends,
 *                                      aber NUR, wenn dort noch nichts von Hand eingetragen ist.
 *
 * Einrichtung: siehe EMPFAENGER.md
 */

const PROJECT_ID = 'gesundheitscockpit';
const UID = 'Kbhtx1MbgMTJDdtdGyfp3DSfIk03';  // Firebase → Authentication → Nutzer → „Nutzer-UID“
const TZ = 'Europe/Berlin';
const MORGEN_BIS_STUNDE = 12;                  // Messungen vor 12 Uhr = morgens, ab 12 Uhr = abends
const BD_REIHE_MIN = 10;                       // Blutdruck-Einzelwerte innerhalb von 10 Minuten = eine Messreihe (Mittelwert)
const BD_GLEICH_SEK = 65;                      // gleicher Wert aus zwei Quellen (Health kürzt Sekunden auf :00) innerhalb von 65 s = derselbe Messwert
const BD_AUTO_QUELLEN = ['Apple Health', 'Omron X7'];   // automatisch übernommene Tageswerte (werden aktualisiert); „Hand“ bleibt
const KALENDER = 'Veronika und Johannes';      // Kalender mit dem Dienstplan
const KALENDER_ID = 'family00451237827764880286@group.calendar.google.com'; // stabile Google-Kalender-ID (bleibt auch bei Umbenennung gleich)
const DIENST_TAGE_ZURUECK = 10, DIENST_TAGE_VOR = 7;

const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

/* ---------- Web-App ---------- */

function doGet(e) {
  if (!keyOk_(e)) return text_('Kein Zugriff');
  if (e.parameter.lage) return lageAntwort_(e);   // „Siri, Lage“ – siehe Lage.gs / LAGE.md
  if (e.parameter.bd === 'neu') return bdFuerAppleHealth_(e);
  if (e.parameter.bd === 'ack') return bdAppleHealthQuittieren_(e);
  return text_('Gesundheitscockpit-Empfänger läuft.');
}

function doPost(e) {
  if (!keyOk_(e)) return text_('Kein Zugriff');
  try {
    const payload = JSON.parse(e.postData.contents);
    if (payload && payload.typ === 'training') {
      const r = trainingSpeichern_(payload);
      log_('OK Training ' + JSON.stringify(r));
      return text_('OK ' + JSON.stringify(r));
    }
    // Aufbau jeder Lieferung kurz protokollieren (nur Schlüssel und Anzahl, keine Werte) – hilft bei der Fehlersuche
    try {
      const d = (payload && payload.data) || {};
      const aufbau = Object.keys(d).map((k) => `${k}:${Array.isArray(d[k]) ? d[k].length : typeof d[k]}`).join(', ');
      const med = medikamenteListe_(payload);
      PropertiesService.getScriptProperties().setProperty('LETZTER_AUFBAU', new Date().toISOString() + ' data{' + aufbau + '} oben{' + Object.keys(payload || {}).join(', ') + '}' +
        (med.length ? ' · erstes Medikament: ' + JSON.stringify(Object.assign({}, med[0], { codings: undefined })).slice(0, 300) : ''));
    } catch (err) { /* nur Protokoll */ }
    const res = verarbeiten_(payload);
    // Hinweis: dienstAktualisieren() läuft über den eigenen 3-Stunden-Trigger und NICHT mehr synchron in doPost(),
    // damit Health Auto Export im iOS-Hintergrund (enges Timeout!) in ~1 Sekunde statt ~15 Sekunden fertig wird.
    log_('OK ' + JSON.stringify(res));
    return text_('OK ' + JSON.stringify(res));
  } catch (err) {
    log_('FEHLER ' + err);
    return text_('FEHLER ' + err);
  }
}

/* ---------- Einrichtung (einmal im Editor ausführen) ---------- */

function einrichten() {
  const props = PropertiesService.getScriptProperties();
  let key = props.getProperty('KEY');
  if (!key) {
    key = Utilities.getUuid().replace(/-/g, '');
    props.setProperty('KEY', key);
  }
  if (UID.indexOf('HIER_') === 0) throw new Error('Bitte oben im Code bei UID deine Firebase-Nutzer-UID eintragen.');
  // Test-Schreibzugriff auf Firestore
  patch_(`users/${UID}/health/_test`, { test: 'ok', zeit: new Date().toISOString() });
  Logger.log('✓ Firestore-Zugriff funktioniert.');
  // Dienste aus dem Kalender + Zeitsteuerung alle 3 Stunden
  Logger.log('✓ Dienste übertragen: ' + dienstAktualisieren() + ' Tage');
  if (!ScriptApp.getProjectTriggers().some((t) => t.getHandlerFunction() === 'dienstAktualisieren')) {
    ScriptApp.newTrigger('dienstAktualisieren').timeBased().everyHours(3).create();
    Logger.log('✓ Zeitsteuerung für Dienste angelegt (alle 3 Stunden).');
  }
  const url = ScriptApp.getService().getUrl();
  Logger.log('Schlüssel (KEY): ' + key);
  if (url && url.indexOf('/dev') > 0) {
    Logger.log('⚠ Hinweis: ScriptApp.getService().getUrl() zeigt im Editor die Test-URL (/dev).');
    Logger.log('Bitte die echte Web-App-URL aus „Bereitstellen → Bereitstellungen verwalten“ (endet auf /exec) nehmen und ?key=' + key + ' anhängen.');
  } else {
    Logger.log('URL für Health Auto Export / Omron-Brücke:\n' + (url ? url + '?key=' + key : '(erst bereitstellen, dann erneut ausführen)'));
  }
}

/* ---------- Verarbeitung ---------- */

function verarbeiten_(payload) {
  const metrics = (payload && payload.data && payload.data.metrics) || [];
  const tage = {}; // datum → { health:{}, bd:[] }
  const tag = (d) => (tage[d] = tage[d] || { health: {}, bd: [] });

  metrics.forEach((m) => {
    const name = m.name;
    (m.data || []).forEach((e) => {
      const p = parseDate_(e.date);
      if (!p) return;
      const t = tag(p.datum);
      switch (name) {
        case 'weight_body_mass':
          if (isNum_(e.qty)) t.health.gewicht = round_(e.qty, 1);
          break;
        case 'heart_rate': {
          // Puls zur Blutdruckmessung: Omron schreibt ihn als Herzfrequenz nach Apple Health (bzw. die Mac-Brücke direkt)
          const wert = [e.qty, e.Avg, e.avg, e.Max].find(isNum_);
          if (wert != null) (t.hf = t.hf || []).push({ ts: p.ts, wert: wert, quelle: String(e.source || '') });
          break;
        }
        case 'resting_heart_rate':
          if (isNum_(e.qty)) t.health.ruhepuls = Math.round(e.qty);
          break;
        case 'heart_rate_variability':
          if (isNum_(e.qty)) (t.hrv = t.hrv || []).push(e.qty);
          break;
        case 'blood_pressure':
          if (isNum_(e.systolic) && isNum_(e.diastolic) && e.systolic > 0 && e.diastolic > 0) {
            t.bd.push({ sys: Math.round(e.systolic), dia: Math.round(e.diastolic), zeit: p.zeit, ts: p.ts, tagesmittel: p.zeit === '00:00',
              quelle: String(e.source || 'Apple Health') });
          }
          break;
        case 'sleep_analysis':
          if (isNum_(e.totalSleep) || isNum_(e.deep)) {
            // zusammengefasste Daten (pro Nacht)
            t.health.schlaf = {
              gesamt: round_(e.totalSleep || ((e.core || 0) + (e.deep || 0) + (e.rem || 0) + (e.asleep || 0)), 2),
              tief: round_(e.deep || 0, 2), rem: round_(e.rem || 0, 2), kern: round_(e.core || 0, 2),
              wach: round_(e.awake || 0, 2),
              start: zeitAus_(e.sleepStart || e.inBedStart), ende: zeitAus_(e.sleepEnd || e.inBedEnd),
            };
          } else if (e.value && isNum_(e.qty)) {
            // Einzelphasen: dem Tag des Phasen-Endes zuordnen
            const pe = parseDate_(e.endDate || e.end || e.date) || p;
            const tt = tag(pe.datum);
            const s = (tt.phasen = tt.phasen || { Core: 0, Deep: 0, REM: 0, Awake: 0, Asleep: 0, start: null, ende: null });
            const key = String(e.value);
            s[key] = (s[key] || 0) + e.qty;
            const ps = parseDate_(e.startDate || e.start || e.date);
            if (ps && (!s.start || ps.ts < s.start.ts)) s.start = ps;
            if (!s.ende || pe.ts > s.ende.ts) s.ende = pe;
          }
          break;
      }
    });
  });

  // Blutdruck: Rohwerte früherer Lieferungen dazunehmen (Health Auto Export UND Mac-Brücke liefern für denselben Tag).
  // So ergänzt jede Lieferung nur – eine spätere, unvollständige Lieferung löscht keine Messreihe mehr.
  const bdTage = Object.keys(tage).filter((d) => tage[d].bd.some((b) => !b.tagesmittel));
  if (bdTage.length) {
    const alt = getDocsAll_(bdTage.map((d) => `users/${UID}/health/${d}`));
    bdTage.forEach((d, i) => {
      const t = tage[d], a = alt[i] || {};
      (a.bdRoh || []).forEach((b) => { if (b && isNum_(b.ts)) t.bd.push({ sys: b.sys, dia: b.dia, zeit: b.zeit, ts: b.ts, quelle: b.quelle || 'Apple Health' }); });
      (a.hfRoh || []).forEach((h) => { if (h && isNum_(h.ts)) (t.hf = t.hf || []).push({ ts: h.ts, wert: h.wert, quelle: h.quelle || '' }); });
    });
  }

  let geschrieben = 0, gefuellt = 0;
  const jetzt = new Date().toISOString();
  const healthPatches = [];
  const tageKandidaten = [];

  Object.keys(tage).sort().forEach((datum) => {
    const t = tage[datum];
    if (t.hrv) t.health.hrv = Math.round(t.hrv.reduce((a, b) => a + b, 0) / t.hrv.length);
    if (t.phasen && !t.health.schlaf) {
      const s = t.phasen;
      t.health.schlaf = {
        gesamt: round_(s.Core + s.Deep + s.REM + s.Asleep, 2), tief: round_(s.Deep, 2), rem: round_(s.REM, 2),
        kern: round_(s.Core, 2), wach: round_(s.Awake, 2),
        start: s.start ? s.start.zeit : null, ende: s.ende ? s.ende.zeit : null,
      };
    }
    // Einzelwerte, die innerhalb von BD_REIHE_MIN Minuten liegen, sind EINE Messreihe (z. B. Omron X7: 3 Messungen) → Mittelwert
    const roh = ohneDoppelte_(t.bd.filter((b) => !b.tagesmittel), (a, b) => a.sys === b.sys && a.dia === b.dia);
    if (t.hf) t.hf = ohneDoppelte_(t.hf, (a, b) => a.wert === b.wert);
    const einzel = [];
    roh.forEach((b) => {
      const reihe = einzel[einzel.length - 1];
      if (reihe && b.ts - reihe.ts0 <= BD_REIHE_MIN * 60000) reihe.werte.push(b);
      else einzel.push({ ts0: b.ts, zeit: b.zeit, werte: [b] });
    });
    einzel.forEach((r) => {
      r.sys = Math.round(r.werte.reduce((x, b) => x + b.sys, 0) / r.werte.length);
      r.dia = Math.round(r.werte.reduce((x, b) => x + b.dia, 0) / r.werte.length);
      // Puls: Herzfrequenzwerte im Zeitfenster der Messreihe (bevorzugt vom Blutdruckgerät)
      const ende = r.werte[r.werte.length - 1].ts;
      const fenster = (t.hf || []).filter((h) => h.ts >= r.ts0 - 60000 && h.ts <= ende + 180000);
      const vomGeraet = fenster.filter((h) => /omron|blutdruck|blood/i.test(h.quelle));
      const hf = vomGeraet.length ? vomGeraet : fenster;
      r.puls = hf.length ? Math.round(hf.reduce((x, h) => x + h.wert, 0) / hf.length) : null;
      r.hfGenutzt = hf;
      r.quelle = r.werte.some((b) => /mac-brücke/i.test(b.quelle)) ? 'Omron X7' : 'Apple Health';
    });
    const mittel = t.bd.filter((b) => b.tagesmittel);
    if (einzel.length) t.health.bdMessungen = einzel.map((r) => ({ sys: r.sys, dia: r.dia, puls: r.puls, zeit: r.zeit, anzahl: r.werte.length, einzel: r.werte.map((b) => `${b.sys}/${b.dia}`).join(' · ') }));
    if (mittel.length) t.health.bdTagesmittel = { sys: mittel[0].sys, dia: mittel[0].dia };
    if (roh.length) {
      // Rohwerte für die nächste Lieferung aufheben (nur die Pulswerte, die zu Messreihen gehören – nicht die ganze Apple-Watch-Herzfrequenz)
      t.health.bdRoh = roh.map((b) => ({ ts: b.ts, sys: b.sys, dia: b.dia, zeit: b.zeit, quelle: b.quelle }));
      t.health.hfRoh = ohneDoppelte_([].concat.apply([], einzel.map((r) => r.hfGenutzt)), (a, b) => a.wert === b.wert)
        .map((h) => ({ ts: h.ts, wert: h.wert, quelle: h.quelle }));
    }

    if (Object.keys(t.health).length) {
      healthPatches.push({ path: `users/${UID}/health/${datum}`, obj: Object.assign({ datum: datum, aktualisiert: jetzt }, t.health) });
      geschrieben++;
    }

    // Tagesdokument nur dort ergänzen, wo noch nichts eingetragen ist
    const morgen = einzel.filter((b) => Number(b.zeit.slice(0, 2)) < MORGEN_BIS_STUNDE)[0];   // erste Messreihe des Morgens
    const abendListe = einzel.filter((b) => Number(b.zeit.slice(0, 2)) >= MORGEN_BIS_STUNDE);
    const abend = abendListe[0];   // erste Messreihe ab 12 Uhr (vor der Abendtablette); weitere bleiben in bdMessungen
    if (t.health.gewicht != null || morgen || abend) {
      tageKandidaten.push({ datum: datum, gewicht: t.health.gewicht, morgen: morgen, abend: abend });
    }
  });

  // Alle Health-Dokumente parallel in einem Schwung schreiben (ca. 10x schneller für iOS-Hintergrund-Sync!)
  patchAll_(healthPatches);

  if (tageKandidaten.length) {
    const vorhandene = getDocsAll_(tageKandidaten.map((k) => `users/${UID}/tage/${k.datum}`));
    const tagePatches = [];
    const bdNeu = (alt, r) => (alt == null || (BD_AUTO_QUELLEN.indexOf(alt.quelle) >= 0 &&
      (alt.sys !== r.sys || alt.dia !== r.dia || alt.zeit !== r.zeit || alt.anzahl !== r.werte.length || alt.quelle !== r.quelle || (r.puls != null && alt.puls !== r.puls))));
    const bdWert = (r) => ({ sys: r.sys, dia: r.dia, puls: r.puls, zeit: r.zeit, quelle: r.quelle, anzahl: r.werte.length });

    tageKandidaten.forEach((k, idx) => {
      const vorhanden = vorhandene[idx] || {};
      const fill = {};
      if (k.gewicht != null && vorhanden.gewicht == null) { fill.gewicht = k.gewicht; fill.gewichtQuelle = 'Apple Health'; }
      if (k.morgen && bdNeu(vorhanden.bdMorgen, k.morgen)) fill.bdMorgen = bdWert(k.morgen);
      if (k.abend && bdNeu(vorhanden.bdAbend, k.abend)) fill.bdAbend = bdWert(k.abend);
      if (Object.keys(fill).length) {
        fill.datum = k.datum;
        tagePatches.push({ path: `users/${UID}/tage/${k.datum}`, obj: fill });
        gefuellt++;
      }
    });
    patchAll_(tagePatches);
  }
  const tabletten = tablettenVerarbeiten_(medikamenteListe_(payload));
  return { tage: Object.keys(tage).length, healthDokumente: geschrieben, ergaenzteTage: gefuellt, tabletten: tabletten };
}

/* ---------- Training aus Analytics ---------- */

// payload = { typ:'training', quelle, version, einstellungen, tage:[{datum,last,ctl,atl,tsb,acwr,dauerH}], aktivitaeten:[{datum,start,name,typ,dauerMin,...,last}] }
function trainingSpeichern_(payload) {
  const tage = payload.tage || [];
  const proTag = {};
  (payload.aktivitaeten || []).forEach((a) => { (proTag[a.datum] = proTag[a.datum] || []).push(a); });
  const jetzt = new Date().toISOString();
  const patches = [];
  tage.forEach((t) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t.datum || '')) return;
    patches.push({
      path: `users/${UID}/training/${t.datum}`,
      obj: {
        datum: t.datum,
        last: num_(t.last), ctl: num_(t.ctl), atl: num_(t.atl), tsb: num_(t.tsb), acwr: num_(t.acwr), dauerH: num_(t.dauerH),
        aktivitaeten: (proTag[t.datum] || []).map((a) => ({
          start: String(a.start || ''), name: String(a.name || '').slice(0, 120), typ: String(a.typ || ''),
          dauerMin: num_(a.dauerMin), distanzKm: num_(a.distanzKm), hfAvg: num_(a.hfAvg), hfMax: num_(a.hfMax),
          wattAvg: num_(a.wattAvg), wattNp: num_(a.wattNp), last: num_(a.last),
        })),
        quelle: String(payload.quelle || 'Analytics') + ' ' + String(payload.version || ''),
        aktualisiert: jetzt,
      },
    });
  });
  patchAll_(patches);
  return { tage: tage.length, aktivitaeten: (payload.aktivitaeten || []).length };
}
function num_(x) { return typeof x === 'number' && isFinite(x) ? x : null; }

/* ---------- Dienste aus dem Kalender ---------- */

// Liest den Kalender und schreibt je Tag users/{UID}/dienste/{Datum} = { datum, liste: [...] }
function dienstAktualisieren() {
  const cal = (KALENDER_ID ? CalendarApp.getCalendarById(KALENDER_ID) : null) || CalendarApp.getCalendarsByName(KALENDER)[0];
  if (!cal) throw new Error(`Kalender „${KALENDER}“ nicht gefunden`);
  const heute = new Date();
  const von = new Date(heute.getTime() - DIENST_TAGE_ZURUECK * 864e5);
  const bis = new Date(heute.getTime() + (DIENST_TAGE_VOR + 1) * 864e5);
  const tage = {};
  for (let t = new Date(von); t <= bis; t = new Date(t.getTime() + 864e5)) {
    tage[Utilities.formatDate(t, TZ, 'yyyy-MM-dd')] = [];
  }
  cal.getEvents(von, bis).forEach((ev) => {
    if (ev.isAllDayEvent() || !istDienst_(ev)) return;
    const s = ev.getStartTime(), e = ev.getEndTime();
    const datum = Utilities.formatDate(s, TZ, 'yyyy-MM-dd');
    if (!tage[datum]) return;
    tage[datum].push({
      titel: ev.getTitle(),
      art: dienstArt_(ev.getTitle(), s, e),
      start: Utilities.formatDate(s, TZ, 'HH:mm'),
      ende: Utilities.formatDate(e, TZ, 'HH:mm'),
      endeDatum: Utilities.formatDate(e, TZ, 'yyyy-MM-dd'),
    });
  });
  const jetzt = new Date().toISOString();
  const patches = Object.keys(tage).map((datum) => {
    tage[datum].sort((a, b) => a.start.localeCompare(b.start));
    return { path: `users/${UID}/dienste/${datum}`, obj: { datum: datum, liste: tage[datum], aktualisiert: jetzt } };
  });
  patchAll_(patches);
  return patches.length;
}

function istDienst_(ev) {
  const t = ev.getTitle() || '', ort = ev.getLocation() || '';
  return /schicht|dienst/i.test(t) || /^R[A-Z]{1,3}\b/.test(t) || /wache/i.test(ort);
}

function dienstArt_(titel, s, e) {
  if (/RN[MH]|nacht/i.test(titel)) return 'nacht';
  const sd = Utilities.formatDate(s, TZ, 'yyyy-MM-dd'), ed = Utilities.formatDate(e, TZ, 'yyyy-MM-dd');
  const h = Number(Utilities.formatDate(s, TZ, 'H'));
  if (sd !== ed || h >= 18) return 'nacht';
  if (h >= 12) return 'spaet';
  if (h < 7) return 'frueh';
  return 'tag';
}

/* ---------- Firestore (REST) ---------- */

function headers_() {
  return {
    Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
    'x-goog-user-project': PROJECT_ID,
  };
}

function buildPatchReq_(path, obj, hdrs) {
  const fields = {};
  Object.keys(obj).forEach((k) => (fields[k] = toValue_(obj[k])));
  const mask = Object.keys(obj).map((k) => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
  return {
    url: `${BASE}/${path}?${mask}`,
    method: 'patch',
    contentType: 'application/json',
    headers: hdrs || headers_(),
    payload: JSON.stringify({ fields: fields }),
    muteHttpExceptions: true,
  };
}

function patch_(path, obj) {
  const req = buildPatchReq_(path, obj);
  const res = UrlFetchApp.fetch(req.url, req);
  if (res.getResponseCode() >= 300) throw new Error('Firestore ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 400));
}

function patchAll_(items) {
  if (!items || !items.length) return;
  const hdrs = headers_();
  for (let i = 0; i < items.length; i += 20) {
    const reqs = items.slice(i, i + 20).map((it) => buildPatchReq_(it.path, it.obj, hdrs));
    UrlFetchApp.fetchAll(reqs).forEach((res) => {
      if (res.getResponseCode() >= 300) throw new Error('Firestore ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 400));
    });
  }
}

function getDocsAll_(paths) {
  if (!paths || !paths.length) return [];
  const hdrs = headers_();
  const outAll = [];
  for (let i = 0; i < paths.length; i += 20) {
    const reqs = paths.slice(i, i + 20).map((p) => ({ url: `${BASE}/${p}`, headers: hdrs, muteHttpExceptions: true }));
    UrlFetchApp.fetchAll(reqs).forEach((res) => {
      if (res.getResponseCode() === 404) { outAll.push(null); return; }
      if (res.getResponseCode() >= 300) throw new Error('Firestore ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 400));
      const d = JSON.parse(res.getContentText());
      const out = {};
      Object.keys(d.fields || {}).forEach((k) => (out[k] = fromValue_(d.fields[k])));
      outAll.push(out);
    });
  }
  return outAll;
}

function getDoc_(path) {
  const res = UrlFetchApp.fetch(`${BASE}/${path}`, { headers: headers_(), muteHttpExceptions: true });
  if (res.getResponseCode() === 404) return null;
  if (res.getResponseCode() >= 300) throw new Error('Firestore ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 400));
  const doc = JSON.parse(res.getContentText());
  const out = {};
  Object.keys(doc.fields || {}).forEach((k) => (out[k] = fromValue_(doc.fields[k])));
  return out;
}

function toValue_(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toValue_) } };
  const fields = {};
  Object.keys(v).forEach((k) => (fields[k] = toValue_(v[k])));
  return { mapValue: { fields: fields } };
}

function fromValue_(v) {
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('stringValue' in v) return v.stringValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromValue_);
  if ('mapValue' in v) {
    const o = {};
    Object.keys(v.mapValue.fields || {}).forEach((k) => (o[k] = fromValue_(v.mapValue.fields[k])));
    return o;
  }
  return null;
}

/* ---------- Hilfsfunktionen ---------- */

// "2026-11-14 06:41:00 +0100" → { datum: "2026-11-14", zeit: "06:41", ts } in deutscher Zeit
function parseDate_(s) {
  if (!s) return null;
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*([+-]\d{2}):?(\d{2})/);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7]}:${m[8]}`;
  const d = new Date(iso);
  return { datum: Utilities.formatDate(d, TZ, 'yyyy-MM-dd'), zeit: Utilities.formatDate(d, TZ, 'HH:mm'), ts: d.getTime() };
}
// Gleiche Messwerte aus zwei Quellen nur einmal zählen: sortiert nach Zeit, „gleich“ = gleiche Werte innerhalb BD_GLEICH_SEK
function ohneDoppelte_(liste, gleich) {
  const out = [];
  liste.slice().sort((a, b) => a.ts - b.ts).forEach((x) => {
    if (!out.some((y) => Math.abs(y.ts - x.ts) <= BD_GLEICH_SEK * 1000 && gleich(x, y))) out.push(x);
  });
  return out;
}
function zeitAus_(s) { const p = parseDate_(s); return p ? p.zeit : null; }
function isNum_(x) { return typeof x === 'number' && isFinite(x); }
function round_(x, n) { const f = Math.pow(10, n); return Math.round(x * f) / f; }
function keyOk_(e) {
  const key = PropertiesService.getScriptProperties().getProperty('KEY');
  return key && e && e.parameter && e.parameter.key === key;
}
function text_(s) { return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.TEXT); }
function log_(s) {
  const p = PropertiesService.getScriptProperties();
  p.setProperty('LETZTER_EMPFANG', new Date().toISOString() + ' ' + String(s).slice(0, 400));
}

/* ---------- Test mit Beispieldaten (im Editor ausführen) ---------- */

function testMitBeispiel() {
  const heute = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const res = verarbeiten_({ data: { metrics: [
    { name: 'resting_heart_rate', units: 'count/min', data: [{ date: heute + ' 00:00:00 +0100', qty: 55 }] },
    { name: 'heart_rate_variability', units: 'ms', data: [{ date: heute + ' 00:00:00 +0100', qty: 42.4 }] },
  ] } });
  Logger.log(JSON.stringify(res));
}

/* ---------- Erinnerungs-Mails (08:45 und 18:30) ---------- */
// Läuft alle 15 Minuten (Zeitsteuerung aus erinnerungEinrichten). Ab 08:45 bzw. 18:30 wird einmal pro Tag
// geprüft, was im Cockpit für heute noch fehlt – nur dann geht eine Mail raus.
// Empfänger: Skripteigenschaft MAIL_AN (falls gesetzt), sonst das Google-Konto, dem dieses Skript gehört.

const COCKPIT_URL = 'https://cockpit.vjbackhaus.de';
const ERINNERUNG = [
  { name: 'morgens', ab: 8 * 60 + 45, felder: ['gewicht', 'bdMorgen', 'tabletteMorgen'] },
  { name: 'abends', ab: 18 * 60 + 30, felder: ['gewicht', 'bdMorgen', 'tabletteMorgen', 'bdAbend', 'tabletteAbend'] },
];
const ERINNERUNG_FENSTER_MIN = 120;   // wird der Zeitpunkt verpasst, holt das Skript ihn bis zu 2 Stunden später nach
const AUFGABE = {
  gewicht: 'Wiegen', bdMorgen: 'Blutdruck morgens', tabletteMorgen: 'Morgentablette',
  bdAbend: 'Blutdruck abends', tabletteAbend: 'Abendtablette',
};

function erinnerungEinrichten() {
  const da = ScriptApp.getProjectTriggers().some((t) => t.getHandlerFunction() === 'erinnerungPruefen');
  if (!da) ScriptApp.newTrigger('erinnerungPruefen').timeBased().everyMinutes(15).create();
  Logger.log(da ? '✓ Zeitsteuerung für Erinnerungen war schon vorhanden.' : '✓ Zeitsteuerung für Erinnerungen angelegt (alle 15 Minuten, Mails ab 08:45 und 18:30).');
  Logger.log('Mails gehen an: ' + empfaenger_());
  erinnerungTesten();
}

// Schickt sofort eine Test-Mail mit dem aktuellen Stand (unabhängig von der Uhrzeit)
function erinnerungTesten() {
  const datum = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const fehlt = fehlend_(datum, ERINNERUNG[1].felder);
  mailSenden_(datum, fehlt.length ? fehlt : ['(Test) – heute ist schon alles eingetragen'], 'Test');
  Logger.log('✓ Test-Mail gesendet. Fehlt heute: ' + (fehlt.map((f) => AUFGABE[f]).join(', ') || 'nichts'));
}

function erinnerungPruefen() {
  // Zuerst das Gewicht direkt von Garmin holen (falls eingerichtet) – Fehler dürfen die Erinnerung nicht stoppen
  if (PropertiesService.getScriptProperties().getProperty('GARMIN_API_KEY')) {
    try { garminAbgleich_(3); } catch (err) { log_('Garmin-Fehler: ' + err); }
  }
  const jetzt = new Date();
  const datum = Utilities.formatDate(jetzt, TZ, 'yyyy-MM-dd');
  const minuten = Number(Utilities.formatDate(jetzt, TZ, 'H')) * 60 + Number(Utilities.formatDate(jetzt, TZ, 'm'));
  const props = PropertiesService.getScriptProperties();
  // Spätesten fälligen Zeitpunkt nehmen (abends vor morgens)
  const slot = ERINNERUNG.slice().reverse().find((s) => minuten >= s.ab && minuten < s.ab + ERINNERUNG_FENSTER_MIN);
  if (!slot) return;
  const merker = 'ERINNERUNG_' + slot.name.toUpperCase();
  if (props.getProperty(merker) === datum) return;   // heute schon geprüft
  const fehlt = fehlend_(datum, slot.felder);
  props.setProperty(merker, datum);
  if (fehlt.length) mailSenden_(datum, fehlt, slot.name);
  props.setProperty('LETZTE_ERINNERUNG', `${new Date().toISOString()} ${slot.name}: ${fehlt.length ? 'Mail – fehlt ' + fehlt.join(', ') : 'alles erledigt, keine Mail'}`);
}

function fehlend_(datum, felder) {
  const t = getDoc_(`users/${UID}/tage/${datum}`) || {};
  const erledigt = {
    gewicht: t.gewicht != null,
    bdMorgen: !!(t.bdMorgen && t.bdMorgen.sys != null),
    tabletteMorgen: t.tabletteMorgen === true,
    bdAbend: !!(t.bdAbend && t.bdAbend.sys != null),
    tabletteAbend: t.tabletteAbend === true,
  };
  return felder.filter((f) => !erledigt[f]);
}

function empfaenger_() {
  return PropertiesService.getScriptProperties().getProperty('MAIL_AN') || Session.getEffectiveUser().getEmail();
}

function mailSenden_(datum, fehlt, art) {
  const namen = fehlt.map((f) => AUFGABE[f] || f);
  const tag = Utilities.formatDate(new Date(datum + 'T12:00:00'), TZ, 'dd.MM.');
  const betreff = (art === 'Test' ? '[Test] ' : '') + `Gesundheitscockpit heute (${tag}) noch unvollständig`;
  const text = `Für heute (${tag}) fehlt im Gesundheitscockpit noch:\n\n${namen.map((n) => '• ' + n).join('\n')}\n\nZum Eintragen: ${COCKPIT_URL}\n\n` +
    'Hinweis: Gewicht und Blutdruck kommen über Apple Health mit etwas Verzögerung an. Hast du gerade erst gemessen, ist die Mail vermutlich schon erledigt.';
  const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:520px;color:#1f2933">
    <h2 style="color:#15294a;margin:0 0 6px">Noch offen für heute (${tag})</h2>
    <p style="margin:0 0 14px;color:#6b7785">Gesundheitscockpit – Erinnerung ${art === 'Test' ? '(Test)' : art}</p>
    <ul style="padding-left:20px;font-size:16px;line-height:1.7;margin:0 0 18px">${namen.map((n) => `<li><b>${n}</b></li>`).join('')}</ul>
    <a href="${COCKPIT_URL}" style="display:inline-block;background:#e8644f;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Cockpit öffnen</a>
    <p style="margin:18px 0 0;font-size:12px;color:#9aa5b1">Gewicht und Blutdruck kommen über Apple Health mit etwas Verzögerung an. Hast du gerade erst gemessen, ist diese Mail vermutlich schon erledigt.</p>
  </div>`;
  MailApp.sendEmail({ to: empfaenger_(), subject: betreff, body: text, htmlBody: html, name: 'Gesundheitscockpit' });
}

/* ---------- Garmin Connect (Personal API): Gewicht direkt von der Waage ---------- */
// Einrichtung: in Garmin Connect (Web) → Einstellungen → Persönlicher API-Schlüssel → Schlüssel erstellen.
// Den Schlüssel als Skripteigenschaft GARMIN_API_KEY eintragen, dann garminTesten ausführen.
// Der Abgleich läuft danach automatisch mit der 15-Minuten-Zeitsteuerung der Erinnerungen.

const GARMIN_BASE = 'https://personal.connectapi.garmin.com';
const GARMIN_TOKEN_URL = GARMIN_BASE + '/personalapitoken-service/personal-api/personal-api-key/token';

function garminTesten() {
  const r = garminAbgleich_(14, true);
  Logger.log('✓ Garmin erreichbar. Gewichtswerte der letzten 14 Tage: ' + r.tage.length);
  r.tage.forEach((t) => Logger.log(`  ${t.datum}: ${t.gewicht} kg` + (t.koerperfett != null ? `, Körperfett ${t.koerperfett} %` : '') + (t.muskelmasse != null ? `, Muskelmasse ${t.muskelmasse} kg` : '') +
    (t.messungen.length > 1 ? `  | alle: ${t.messungen.map((m) => `${m.zeit} ${m.gewicht}`).join(', ')}` : '')));
  if (r.roh) Logger.log('Antwort von Garmin (Auszug): ' + r.roh);
}

function garminToken_() {
  const cache = CacheService.getScriptCache();
  const vorhanden = cache.get('GARMIN_TOKEN');
  if (vorhanden) return vorhanden;
  const key = PropertiesService.getScriptProperties().getProperty('GARMIN_API_KEY');
  if (!key) throw new Error('Skripteigenschaft GARMIN_API_KEY fehlt');
  const res = UrlFetchApp.fetch(GARMIN_TOKEN_URL, {
    method: 'post', headers: { Authorization: 'ApiKey ' + key.trim(), Accept: '*/*' }, muteHttpExceptions: true,
  });
  if (res.getResponseCode() >= 300) throw new Error('Garmin-Token ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 300));
  // Garmin liefert das Token als reinen Text (JWT) – zur Sicherheit auch JSON-Antworten verstehen
  const roh = res.getContentText().trim();
  let token = roh.replace(/^"|"$/g, '');
  if (roh.charAt(0) === '{') {
    const j = JSON.parse(roh);
    token = j.access_token || j.accessToken || j.token;
  }
  if (!token || token.split('.').length < 2) throw new Error('Garmin-Token: unerwartete Antwort (Länge ' + roh.length + ')');
  cache.put('GARMIN_TOKEN', token, 6 * 60 * 60);   // Token gilt 24 h, Cache hält höchstens 6 h
  return token;
}

function garminGet_(pfad) {
  const abruf = () => UrlFetchApp.fetch(GARMIN_BASE + pfad, {
    headers: { Authorization: 'Bearer ' + garminToken_(), Accept: '*/*' }, muteHttpExceptions: true,
  });
  let res = abruf();
  if (res.getResponseCode() === 401) { CacheService.getScriptCache().remove('GARMIN_TOKEN'); res = abruf(); }
  if (res.getResponseCode() >= 300) throw new Error('Garmin ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 300));
  return res.getContentText();
}

// Holt die Gewichtsmessungen der letzten `tage` Tage: Tageswert = erste Messung, alle Messungen mit Uhrzeit
function garminAbgleich_(tage, mitRoh) {
  const heute = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const von = Utilities.formatDate(new Date(Date.now() - (tage - 1) * 86400000), TZ, 'yyyy-MM-dd');
  const text = garminGet_(`/weight-service/weight/range/${von}/${heute}?includeAll=true`);
  const j = JSON.parse(text);

  // Messungen einsammeln (Garmin liefert Gewicht in Gramm, Massen ebenfalls in Gramm)
  const messungen = [];
  const summaries = j.dailyWeightSummaries || (Array.isArray(j) ? j : []);
  summaries.forEach((s) => {
    const liste = s.allWeightMetrics && s.allWeightMetrics.length ? s.allWeightMetrics : (s.latestWeight ? [s.latestWeight] : []);
    liste.forEach((m) => messungen.push(Object.assign({ summaryDate: s.summaryDate }, m)));
  });
  (j.dateWeightList || []).forEach((m) => messungen.push(m));

  const kg = (g) => (isNum_(g) ? round_(g > 1000 ? g / 1000 : g, 1) : null);
  const gesehen = {};
  const proTag = {};   // datum → [Messungen, nach Uhrzeit sortiert]
  messungen.forEach((m) => {
    const ts = m.timestampGMT || m.date || m.samplePk;
    const datum = m.calendarDate || m.summaryDate || (isNum_(ts) ? Utilities.formatDate(new Date(ts), TZ, 'yyyy-MM-dd') : null);
    const gewicht = kg(m.weight);
    if (!datum || gewicht == null) return;
    const id = m.samplePk || `${ts}-${m.weight}`;
    if (gesehen[id]) return;
    gesehen[id] = true;
    (proTag[datum] = proTag[datum] || []).push({
      ts: isNum_(ts) ? ts : 0, gewicht: gewicht,
      zeit: isNum_(ts) ? Utilities.formatDate(new Date(ts), TZ, 'HH:mm') : null,
      koerperfett: isNum_(m.bodyFat) ? round_(m.bodyFat, 1) : null,
      muskelmasse: kg(m.muscleMass), bmi: isNum_(m.bmi) ? round_(m.bmi, 1) : null,
    });
  });

  // Tageswert = ERSTE Messung des Tages (Morgengewicht). Körperwerte aus der ersten Messung, die welche hat
  // (nach dem Training sind Körperfett/Muskelmasse wegen des Wasserverlusts wenig aussagekräftig).
  const ergebnis = Object.keys(proTag).sort().map((datum) => {
    const liste = proTag[datum].sort((x, y) => x.ts - y.ts);
    const erste = liste[0];
    const mitKoerper = liste.find((x) => x.koerperfett != null || x.muskelmasse != null) || {};
    return {
      datum: datum, gewicht: erste.gewicht, uhrzeit: erste.zeit,
      koerperfett: mitKoerper.koerperfett ?? null, muskelmasse: mitKoerper.muskelmasse ?? null, bmi: mitKoerper.bmi ?? erste.bmi ?? null,
      messungen: liste.map((x) => {
        const o = { zeit: x.zeit, gewicht: x.gewicht };
        if (x.koerperfett != null) o.koerperfett = x.koerperfett;
        if (x.muskelmasse != null) o.muskelmasse = x.muskelmasse;
        return o;
      }),
    };
  });

  ergebnis.forEach((t) => {
    const h = { datum: t.datum, gewicht: t.gewicht, gewichtQuelle: 'Garmin', gewichtMessungen: t.messungen, aktualisiert: new Date().toISOString() };
    if (t.koerperfett != null) h.koerperfett = t.koerperfett;
    if (t.muskelmasse != null) h.muskelmasse = t.muskelmasse;
    if (t.bmi != null) h.bmi = t.bmi;
    if (t.uhrzeit) h.gewichtZeit = t.uhrzeit;
    patch_(`users/${UID}/health/${t.datum}`, h);
    // Tagesdokument: von Hand eingetragene Werte (ohne Quelle) bleiben unangetastet,
    // automatisch übernommene (Garmin/Apple Health) werden auf das Morgengewicht korrigiert.
    const vorhanden = getDoc_(`users/${UID}/tage/${t.datum}`) || {};
    const automatisch = vorhanden.gewicht == null || vorhanden.gewichtQuelle === 'Garmin' || vorhanden.gewichtQuelle === 'Apple Health';
    if (automatisch && (vorhanden.gewicht !== t.gewicht || vorhanden.gewichtQuelle !== 'Garmin')) {
      patch_(`users/${UID}/tage/${t.datum}`, { datum: t.datum, gewicht: t.gewicht, gewichtQuelle: 'Garmin' });
    }
  });
  PropertiesService.getScriptProperties().setProperty('LETZTER_GARMIN_ABGLEICH',
    new Date().toISOString() + ' OK ' + ergebnis.map((t) => `${t.datum}=${t.gewicht}` + (t.messungen.length > 1 ? ` (${t.messungen.length} Messungen)` : '')).join(', '));
  return { tage: ergebnis, roh: mitRoh ? text.slice(0, 600) : null };
}

/* ---------- Tabletten aus Apple Health (Medikamente, über Health Auto Export) ---------- */
// Jede als „Taken“ protokollierte Einnahme hakt im Cockpit die Morgen- bzw. Abendtablette ab.
// Morgens/abends richtet sich nach der GEPLANTEN Zeit (vor 12 Uhr = morgens), sonst nach der Einnahmezeit.
// Optional: Skripteigenschaft MEDIKAMENT = Teil des Namens (z. B. „Ramipril“), falls in Health mehrere Medikamente stehen.
// Ab v1.9.0 gibt es im Cockpit keine Hand-Eingabe mehr; Apple Health ist die einzige Quelle.
// Medikamenten-Einträge finden, egal ob unter data.medications, medications oder als Liste
function medikamenteListe_(payload) {
  if (!payload) return [];
  const d = payload.data || {};
  const kandidat = d.medications || d.medicationDoseEvents || payload.medications || payload.medicationDoseEvents || (Array.isArray(d) ? d : null) || [];
  // manche Formate verschachteln: [{ name, data:[...] }]
  const flach = [];
  kandidat.forEach((m) => { if (m && Array.isArray(m.data) && !m.status) m.data.forEach((x) => flach.push(Object.assign({ displayText: m.name || m.displayText }, x))); else flach.push(m); });
  return flach;
}

function tablettenVerarbeiten_(liste) {
  if (!liste.length) return 0;
  const filter = (PropertiesService.getScriptProperties().getProperty('MEDIKAMENT') || '').trim().toLowerCase();
  const proTag = {};   // datum → { morgen: {...}, abend: {...}, alle: [...] }
  const namen = {};
  liste.forEach((m) => {
    const name = String(m.nickname || m.displayText || 'Medikament');
    namen[name] = true;
    if (filter && name.toLowerCase().indexOf(filter) < 0) return;
    const genommen = /^(taken|eingenommen|genommen)$/i.test(String(m.status || '').trim());
    const ein = parseDate_(m.start);
    const plan = parseDate_(m.scheduledDate) || ein;
    if (!ein || !plan) return;
    const t = (proTag[plan.datum] = proTag[plan.datum] || { alle: [] });
    t.alle.push({ name: name, status: String(m.status || ''), geplant: plan.zeit, zeit: ein.zeit });
    if (!genommen) return;
    const halb = Number(plan.zeit.slice(0, 2)) < MORGEN_BIS_STUNDE ? 'morgen' : 'abend';
    if (!t[halb] || ein.ts < t[halb].ts) t[halb] = { ts: ein.ts, zeit: ein.zeit, name: name };
  });

  let gesetzt = 0;
  const jetzt = new Date().toISOString();
  const daten = Object.keys(proTag).sort();
  const healthPatches = daten.map((datum) => ({
    path: `users/${UID}/health/${datum}`,
    obj: { datum: datum, medikamente: proTag[datum].alle, aktualisiert: jetzt },
  }));
  patchAll_(healthPatches);

  const kandidaten = daten.filter((datum) => proTag[datum].morgen || proTag[datum].abend);
  if (kandidaten.length) {
    const vorhandene = getDocsAll_(kandidaten.map((datum) => `users/${UID}/tage/${datum}`));
    const tagePatches = [];
    kandidaten.forEach((datum, idx) => {
      const t = proTag[datum];
      const vorhanden = vorhandene[idx] || {};
      const fill = {};
      [['morgen', 'tabletteMorgen'], ['abend', 'tabletteAbend']].forEach(([halb, feld]) => {
        const e = t[halb];
        if (!e) return;                                                    // Tabletten kommen nur aus Apple Health
        if (vorhanden[feld] === true && vorhanden[feld + 'Zeit'] === e.zeit) return;
        fill[feld] = true; fill[feld + 'Quelle'] = 'Apple Health'; fill[feld + 'Zeit'] = e.zeit;
      });
      if (Object.keys(fill).length) { fill.datum = datum; tagePatches.push({ path: `users/${UID}/tage/${datum}`, obj: fill }); gesetzt++; }
    });
    patchAll_(tagePatches);
  }
  PropertiesService.getScriptProperties().setProperty('LETZTE_TABLETTEN',
    new Date().toISOString() + ' Medikamente in Health: ' + Object.keys(namen).join(', ') + (filter ? ` (Filter: ${filter})` : '') + ` · ${gesetzt} Tag(e) abgehakt`);
  return gesetzt;
}

/* ---------- Apple-Health-Rücksync für Blutdruck (Mac-Brücke → iPhone Kurzbefehl → Apple Health) ---------- */
// Die Mac-Brücke liest das Omron X7 per Bluetooth aus und sendet die Messungen an doPost().
// Da macOS kein Apple Health hat, holt der iOS-Kurzbefehl „Blutdruck nach Health“ alle neuen
// Messungen per GET (?bd=neu), protokolliert sie in Apple Health und quittiert sie (?bd=ack&ids=…).

const BD_HEALTH_SYNCED_KEY = 'BD_HEALTH_SYNCED';
const BD_HEALTH_MAX_IDS = 500;
const BD_HEALTH_MAX_PRO_ABRUF = 50;

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function bdSyncedIdsLaden_() {
  const raw = PropertiesService.getScriptProperties().getProperty(BD_HEALTH_SYNCED_KEY);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (err) {
    return [];
  }
}

function bdOffeneMessungen_(tage, alle) {
  const n = Math.min(Math.max(Number(tage) || 7, 1), 30);
  const jetzt = Date.now();
  const pfade = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = Utilities.formatDate(new Date(jetzt - i * 86400000), TZ, 'yyyy-MM-dd');
    pfade.push(`users/${UID}/health/${d}`);
  }
  const docs = getDocsAll_(pfade);
  const quittiert = alle ? {} : bdSyncedIdsLaden_().reduce((m, id) => { m[id] = true; return m; }, {});
  const liste = [];
  const gesehen = {};

  docs.forEach((doc) => {
    if (!doc || !Array.isArray(doc.bdRoh) || !doc.bdRoh.length) return;
    const hfListe = Array.isArray(doc.hfRoh) ? doc.hfRoh : [];
    doc.bdRoh.forEach((b) => {
      if (!b || !isNum_(b.ts) || !isNum_(b.sys) || !isNum_(b.dia)) return;
      // Werte, die schon aus Apple Health kamen, nicht erneut zurückschreiben
      if (!alle && String(b.quelle || '').trim() === 'Apple Health') return;
      const id = `${Math.round(b.ts)}_${Math.round(b.sys)}_${Math.round(b.dia)}`;
      if (quittiert[id] || gesehen[id]) return;
      gesehen[id] = true;

      // Passenden Puls im Zeitfenster ±90 s suchen (bevorzugt vom Blutdruckgerät)
      let besterHf = null;
      let besterAbstand = 90001;
      hfListe.forEach((h) => {
        if (!h || !isNum_(h.ts) || !isNum_(h.wert)) return;
        const abst = Math.abs(h.ts - b.ts);
        if (abst > 90000) return;
        const istGeraet = /omron|mac-brücke|blutdruck|blood/i.test(String(h.quelle || ''));
        const effektiv = istGeraet ? abst : abst + 10000;
        if (effektiv < besterAbstand) {
          besterAbstand = effektiv;
          besterHf = Math.round(h.wert);
        }
      });

      const dt = new Date(b.ts);
      liste.push({
        id: id,
        ts: Math.round(b.ts),
        iso: Utilities.formatDate(dt, TZ, "yyyy-MM-dd'T'HH:mm:ssXXX"),
        datum: Utilities.formatDate(dt, TZ, 'yyyy-MM-dd HH:mm:ss'),
        sys: Math.round(b.sys),
        dia: Math.round(b.dia),
        puls: besterHf != null ? besterHf : 0,
      });
    });
  });

  liste.sort((a, b) => a.ts - b.ts);
  return liste.slice(0, BD_HEALTH_MAX_PRO_ABRUF);
}

function bdFuerAppleHealth_(e) {
  const tage = e && e.parameter ? e.parameter.tage : 7;
  const alle = e && e.parameter && e.parameter.alle === '1';
  const messungen = bdOffeneMessungen_(tage, alle);
  const ids = messungen.map((m) => m.id).join(',');
  return json_({
    ok: true,
    anzahl: messungen.length,
    ids: ids,
    messungen: messungen,
  });
}

function bdAppleHealthQuittieren_(e) {
  const raw = String((e && e.parameter && e.parameter.ids) || '').trim();
  const neu = raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  if (!neu.length) return json_({ ok: true, quittiert: 0 });
  const alt = bdSyncedIdsLaden_();
  const bekannt = alt.reduce((m, id) => { m[id] = true; return m; }, {});
  let hinzu = 0;
  neu.forEach((id) => {
    if (!bekannt[id]) {
      alt.push(id);
      bekannt[id] = true;
      hinzu++;
    }
  });
  const gekuerzt = alt.slice(-BD_HEALTH_MAX_IDS);
  const props = PropertiesService.getScriptProperties();
  props.setProperty(BD_HEALTH_SYNCED_KEY, JSON.stringify(gekuerzt));
  props.setProperty('LETZTER_HEALTH_RUECKSYNC', `${new Date().toISOString()} OK +${hinzu} (gesamt ${gekuerzt.length})`);
  return json_({ ok: true, quittiert: hinzu, gesamt: gekuerzt.length });
}

function bdFuerHealthTesten() {
  const offen = bdOffeneMessungen_(7, false);
  Logger.log('Offene Blutdruck-Messungen für Apple Health (letzte 7 Tage): ' + offen.length);
  offen.forEach((m) => Logger.log(`  ${m.iso} · ${m.sys}/${m.dia}` + (m.puls ? ` · Puls ${m.puls}` : '') + ` (${m.id})`));
}

function bdHealthSyncZuruecksetzen() {
  PropertiesService.getScriptProperties().deleteProperty(BD_HEALTH_SYNCED_KEY);
  Logger.log('✓ Quittierte Apple-Health-IDs zurückgesetzt. Beim nächsten Kurzbefehl-Lauf werden offene Messungen der letzten 7 Tage erneut angeboten.');
}
