/**
 * „Siri, Lage“ – Morgenbriefing für das ganze Ecosystem
 * ----------------------------------------------------------
 * Liegt als zweite Datei im Apps-Script-Projekt „Gesundheitscockpit Empfänger“ (neben Code.gs)
 * und nutzt dessen Firestore-Zugriff, Kalender und Schlüssel mit.
 *
 *   GET <Empfänger-URL>?key=…&lage=text   → Sprechtext für Siri (ca. 30 Sekunden)
 *   GET <Empfänger-URL>?key=…&lage=json   → alles strukturiert (für die Board-Kachel)
 *   optional &datum=JJJJ-MM-TT            → anderen Tag abfragen (zum Testen)
 *
 * Quellen:
 *   Dienst     → Kalender „Veronika und Johannes“ (Termine mit Uhrzeit, wie dienstAktualisieren)
 *   Trainings- → derselbe Kalender, Ganztagestermine „🚴 Zwift: …“ / „🧘 Ruhetag …“ (sync_calendar.py)
 *   plan
 *   Erholung   → Firestore health/{Datum} (Schlaf, Ruhepuls, HRV) + training/{Datum} (TSB aus Analytics),
 *                gleiche Regeln wie die Erholungs-Ampel im Cockpit
 *   Wetter     → Open-Meteo (kostenlos, ohne Schlüssel), 30 Minuten zwischengespeichert
 *   Service &  → Moppedtagebuch-Firestore (Projekt „moppedtagebuch“): KM-Stand, nächster Service
 *   HU/AU        und nächste HU/AU, gleiche Rechnung wie die App (Technik-Daten + Service-/Finanz-Einträge)
 *
 * Einrichtung und Kurzbefehl: siehe LAGE.md
 */

const LAGE = {
  ANREDE: 'Johannes',
  ORT: { name: 'Neubiberg', lat: 48.077, lon: 11.658 },
  // Fahrtag-Ampel für die Versys – alle Grenzwerte hier anpassbar
  FAHRT: {
    saisonMonate: null,          // z. B. [3,4,5,6,7,8,9,10] bei Saisonkennzeichen 03–10; null = ganzjährig
    tempRot: 3,                  // °C: darunter Glättegefahr → Rot
    tempGelb: 8,                 // °C: darunter kalt, Reifen werden kaum warm → Gelb
    regenProzentRot: 60,         // Regenwahrscheinlichkeit im Fenster
    regenProzentGelb: 30,
    regenMmRot: 0.5,             // Regenmenge im Fenster (Summe, mm)
    nassMm: 1,                   // Regen in den 12 Stunden vorher → Straßen evtl. noch nass
    boeenRot: 60,                // km/h
    boeenGelb: 45,
    fensterMinStunden: 2,        // kürzer lohnt die Ausfahrt nicht
    abSonnenaufgangMin: 30,      // frühestens 30 Minuten nach Sonnenaufgang
    nachNachtdienstAb: '14:00',  // nach dem Nachtdienst erst schlafen
    vorDienstMin: 60,            // Puffer vor einem Tagdienst
    nachDienstMin: 30,           // Puffer nach einem Tagdienst
    vorNachtdienstMin: 240,      // vor dem Nachtdienst rechtzeitig zurück sein und ruhen
    schlafRot: 5,                // Stunden: darunter nicht aufs Motorrad
  },
};

// Moppedtagebuch: liest mit dem Google-Konto dieses Skripts (Inhaber beider Firebase-Projekte).
// Die Nutzer-UID wird beim ersten Abruf automatisch gesucht und als Skripteigenschaft MOPPED_UID gemerkt.
const LAGE_MOPPED = {
  PROJECT_ID: 'moppedtagebuch',
  WARN_KM: 1000,
  WARN_TAGE: 30,
  DEFAULT_HU_AU: '04/2027',
  HU_AU_WARN_MONATE: 2,
};

const LAGE_DIENST_NAME = { nacht: 'Nachtdienst', spaet: 'Spätdienst', tag: 'Tagdienst', frueh: 'Frühdienst' };
const LAGE_STUFE = { gruen: 0, gelb: 1, rot: 2 };
const LAGE_WOCHENTAG = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
// Richtwerte Sonnenaufgang/-untergang München (Monatsmitte), nur falls der Wetterdienst ausfällt
const LAGE_SONNE_MUENCHEN = [['08:00', '16:45'], ['07:30', '17:30'], ['06:40', '18:15'], ['06:35', '20:00'], ['05:45', '20:40'], ['05:15', '21:15'],
  ['05:30', '21:10'], ['06:10', '20:30'], ['06:55', '19:25'], ['07:40', '18:20'], ['07:20', '16:40'], ['07:55', '16:20']];
const LAGE_MONAT = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];

/* ====================== Web-Zugriff (aus doGet in Code.gs) ====================== */

function lageAntwort_(e) {
  const p = (e && e.parameter) || {};
  const heute = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const datum = /^\d{4}-\d{2}-\d{2}$/.test(p.datum || '') ? p.datum : heute;
  let lage;
  try {
    lage = lageErstellen_(datum);
  } catch (err) {
    PropertiesService.getScriptProperties().setProperty('LETZTE_LAGE', new Date().toISOString() + ' FEHLER ' + err);
    return text_('Die Lage konnte ich gerade nicht zusammenstellen. Fehler: ' + (err && err.message ? err.message : err));
  }
  PropertiesService.getScriptProperties().setProperty('LETZTE_LAGE', new Date().toISOString() + ' ' + datum + ' Fahrtag ' + lage.fahrtag.stufe);
  if (p.lage === 'json') {
    return ContentService.createTextOutput(JSON.stringify(lage)).setMimeType(ContentService.MimeType.JSON);
  }
  return text_(lage.sprechtext);
}

/** Im Editor ausführen: zeigt die heutige Lage im Ausführungsprotokoll. */
function lageTesten() {
  const lage = lageErstellen_(Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'));
  Logger.log(lage.sprechtext);
  Logger.log(JSON.stringify(lage, null, 2));
}

/* ====================== Daten sammeln (Apps Script) ====================== */

function lageErstellen_(datum) {
  const heute = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const jetzt = datum === heute ? lageMin_(Utilities.formatDate(new Date(), TZ, 'HH:mm')) : null;
  const kal = lageKalender_(datum);

  const healthKeys = [];
  for (let i = 0; i <= 29; i++) healthKeys.push(lageTag_(datum, -i));
  const trainingKeys = [lageTag_(datum, -1), datum];
  const docs = getDocsAll_(healthKeys.map((k) => `users/${UID}/health/${k}`).concat(trainingKeys.map((k) => `users/${UID}/training/${k}`)));
  const health = {}, training = {};
  healthKeys.forEach((k, i) => { if (docs[i]) health[k] = docs[i]; });
  trainingKeys.forEach((k, i) => { const d = docs[healthKeys.length + i]; if (d) training[k] = d; });

  let wetter = null, wetterFehler = null;
  try { wetter = lageWetterLaden_(); } catch (err) { wetterFehler = String(err && err.message ? err.message : err); }

  let mopped = null, moppedFehler = null;
  try { mopped = lageMoppedLaden_(); } catch (err) { moppedFehler = String(err && err.message ? err.message : err); }

  return lageBerechnen_({ datum, jetzt, dienste: kal.dienste, plan: kal.plan, health, training, wetter, wetterFehler, mopped, moppedFehler });
}

// Technik-Daten + km-Werte aus Service- und Finanz-Einträgen des Moppedtagebuchs
function lageMoppedLaden_() {
  const base = `https://firestore.googleapis.com/v1/projects/${LAGE_MOPPED.PROJECT_ID}/databases/(default)/documents`;
  const hdrs = { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'x-goog-user-project': LAGE_MOPPED.PROJECT_ID };
  const holen = (url) => {
    const res = UrlFetchApp.fetch(url, { headers: hdrs, muteHttpExceptions: true });
    if (res.getResponseCode() === 404) return null;
    if (res.getResponseCode() >= 300) throw new Error('Moppedtagebuch ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
    return JSON.parse(res.getContentText());
  };
  const felder = (doc) => { const o = {}; Object.keys((doc && doc.fields) || {}).forEach((k) => (o[k] = fromValue_(doc.fields[k]))); return o; };

  const props = PropertiesService.getScriptProperties();
  let uid = props.getProperty('MOPPED_UID');
  let tech = uid ? holen(`${base}/users/${uid}/data/technical_data`) : null;
  if (!tech) {
    // UID suchen: users/{uid} existiert oft nur als „Ordner“ – deshalb showMissing
    const liste = holen(`${base}/users?showMissing=true&pageSize=50`) || {};
    uid = null;
    (liste.documents || []).some((d) => {
      const kandidat = d.name.split('/').pop();
      const t = holen(`${base}/users/${kandidat}/data/technical_data`);
      if (t) { uid = kandidat; tech = t; return true; }
      return false;
    });
    if (!uid) throw new Error('keine Technik-Daten im Moppedtagebuch gefunden');
    props.setProperty('MOPPED_UID', uid);
  }
  const sammlung = (name, felderListe) => {
    const out = [];
    let token = '';
    for (let i = 0; i < 10; i++) {
      const maske = felderListe.map((f) => 'mask.fieldPaths=' + f).join('&');
      const r = holen(`${base}/users/${uid}/${name}?pageSize=300&${maske}${token ? '&pageToken=' + encodeURIComponent(token) : ''}`) || {};
      (r.documents || []).forEach((d) => out.push(felder(d)));
      if (!r.nextPageToken) break;
      token = r.nextPageToken;
    }
    return out;
  };
  return {
    tech: felder(tech),
    service: sammlung('service', ['km', 'date', 'nextDue']),
    finance: sammlung('finance', ['km']),
  };
}

// Dienste (mit Uhrzeit) und Trainingsplan (Ganztagestermine) von gestern bis +7 Tage
function lageKalender_(datum) {
  const cal = (KALENDER_ID ? CalendarApp.getCalendarById(KALENDER_ID) : null) || CalendarApp.getCalendarsByName(KALENDER)[0];
  if (!cal) throw new Error(`Kalender „${KALENDER}“ nicht gefunden`);
  const von = Utilities.parseDate(lageTag_(datum, -1) + ' 00:00', TZ, 'yyyy-MM-dd HH:mm');
  const bis = Utilities.parseDate(lageTag_(datum, 8) + ' 00:00', TZ, 'yyyy-MM-dd HH:mm');
  const dienste = {}, plan = {};
  cal.getEvents(von, bis).forEach((ev) => {
    const titel = ev.getTitle() || '';
    if (ev.isAllDayEvent()) {
      if (!lageIstPlan_(titel)) return;
      const k = Utilities.formatDate(ev.getAllDayStartDate(), TZ, 'yyyy-MM-dd');
      plan[k] = { titel: titel, beschreibung: ev.getDescription() || '' };
      return;
    }
    if (!istDienst_(ev)) return;
    const s = ev.getStartTime(), e = ev.getEndTime();
    const k = Utilities.formatDate(s, TZ, 'yyyy-MM-dd');
    (dienste[k] = dienste[k] || []).push({
      titel: titel,
      art: dienstArt_(titel, s, e),
      start: Utilities.formatDate(s, TZ, 'HH:mm'),
      ende: Utilities.formatDate(e, TZ, 'HH:mm'),
      endeDatum: Utilities.formatDate(e, TZ, 'yyyy-MM-dd'),
      ort: ev.getLocation() || '',
    });
  });
  Object.keys(dienste).forEach((k) => dienste[k].sort((a, b) => a.start.localeCompare(b.start)));
  return { dienste, plan };
}

function lageWetterLaden_() {
  const cache = CacheService.getScriptCache();
  const alt = cache.get('LAGE_WETTER');
  if (alt) return JSON.parse(alt);
  const o = LAGE.ORT;
  const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + o.lat + '&longitude=' + o.lon +
    '&hourly=temperature_2m,precipitation_probability,precipitation,snowfall,wind_gusts_10m,weather_code' +
    '&daily=sunrise,sunset&past_days=2&forecast_days=3&timezone=Europe%2FBerlin';
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) throw new Error('Wetterdienst ' + res.getResponseCode());
  const txt = res.getContentText();
  try { cache.put('LAGE_WETTER', txt, 1800); } catch (err) { /* zu groß o. Ä. – dann eben ohne Cache */ }
  return JSON.parse(txt);
}

/* ====================== Auswertung (reines JavaScript, ohne Apps-Script-Dienste) ====================== */

// inp = { datum, jetzt (Minuten seit 0 Uhr oder null), dienste:{Datum:[…]}, plan:{Datum:{titel,beschreibung}},
//         health:{Datum:{…}}, training:{Datum:{…}}, wetter: Open-Meteo-JSON | null, wetterFehler }
function lageBerechnen_(inp) {
  const d = inp.datum;
  const dienst = lageDienst_(d, inp.dienste || {});
  const plan = lagePlan_(d, inp.plan || {}, inp.training || {});
  const erholung = lageErholung_(d, inp.health || {}, inp.training || {}, dienst);
  const wetter = inp.wetter ? lageWetter_(d, inp.wetter) : null;
  const service = inp.mopped ? lageService_(d, inp.mopped) : { stufe: 'unbekannt', fehler: inp.moppedFehler || 'keine Daten' };
  const huAu = inp.mopped ? lageHuAu_(d, inp.mopped) : { stufe: 'unbekannt', fehler: inp.moppedFehler || 'keine Daten' };
  const fahrtag = lageFahrtag_(d, inp.jetzt, dienst, plan, erholung, wetter, inp.wetterFehler, service, huAu);
  const lage = { datum: d, erstellt: inp.jetzt != null ? lageHHMM_(inp.jetzt) : null, dienst, plan, erholung, wetter, fahrtag, service, huAu };
  lage.sprechtext = lageSprechtext_(lage, inp.jetzt);
  if (wetter) delete wetter._stunden;   // Stundenwerte nur intern für die Ampel
  return lage;
}

/* ---------- Dienst ---------- */

function lageDienst_(d, dienste) {
  const nachNacht = (dienste[lageTag_(d, -1)] || []).find((x) => x.art === 'nacht' && x.endeDatum === d) || null;
  const heute = (dienste[d] || []).filter((x) => !(x === nachNacht));
  let naechster = null;
  for (let i = 1; i <= 7 && !naechster; i++) {
    const k = lageTag_(d, i);
    if ((dienste[k] || []).length) naechster = Object.assign({ datum: k, inTagen: i }, dienste[k][0]);
  }
  return { nachNacht, heute, naechster };
}

// „RNM (Nachtschicht)“ → { kuerzel:'RNM', name:'Nachtschicht' }
function lageDienstName_(x) {
  const t = String(x.titel || '').trim();
  const m = t.match(/^(\S+)\s*\(([^)]+)\)/);
  if (m) return { kuerzel: m[1], name: m[2] };
  return { kuerzel: t.split(' ')[0] || '', name: LAGE_DIENST_NAME[x.art] || 'Dienst' };
}

/* ---------- Trainingsplan ---------- */

function lageIstPlan_(titel) {
  return /zwift|ruhetag|regeneration|🚴|🧘|🏃|laufen|lauf:/i.test(titel || '');
}

function lagePlan_(d, plan, training) {
  const p = plan[d];
  const erledigt = ((training[d] && training[d].aktivitaeten) || []).map((a) => ({ name: a.name, dauerMin: a.dauerMin, last: a.last }));
  if (!p) return { vorhanden: false, erledigt };
  const titel = p.titel || '';
  const ruhetag = /ruhetag/i.test(titel);
  const kern = titel.replace(/^[^A-Za-zÄÖÜäöü0-9]+/, '').replace(/^(Zwift|Lauf|Laufen|Rad)\s*:\s*/i, '');
  const m = kern.match(/^(.*?)\s*\((\d+)\s*min(?:\s*[•·]\s*([\d/]+)\s*W)?\)/i);
  const name = (m ? m[1] : kern.split(' (')[0]).trim();
  const dauerMin = m ? Number(m[2]) : null;
  const watt = m && m[3] ? m[3] : null;
  const ziel = ((p.beschreibung || '').match(/Ziel:\s*([^|]+)/) || [])[1];
  const intensiv = /vo2|schwelle|sweet|threshold|intervall|\d+\s*[x×]\s*\d+|sprint|rennen|race|ftp|test/i.test(name) && !/kadenz/i.test(name);
  return {
    vorhanden: true, ruhetag, name: ruhetag ? 'Ruhetag' : name, dauerMin: ruhetag ? 0 : dauerMin, watt,
    ziel: ziel ? ziel.trim() : null, intensiv: !ruhetag && intensiv, titel, erledigt,
  };
}

/* ---------- Erholung (gleiche Regeln wie die Ampel im Cockpit) ---------- */

function lageErholung_(d, health, training, dienst) {
  // Heute noch keine Werte (z. B. sehr früh)? Dann gestern/vorgestern.
  const q = [d, lageTag_(d, -1), lageTag_(d, -2)].find((k) => health[k]) || null;
  const h = q ? health[q] : {};
  const gruende = [];
  const add = (stufe, text, feld) => gruende.push({ stufe, text, feld: feld || null });
  if (dienst.nachNacht) add('gelb', 'nach Nachtdienst');
  (dienst.heute || []).forEach((x) => { if (x.art === 'nacht') add('gelb', 'heute Nachtdienst'); });

  const sch = h.schlaf && h.schlaf.gesamt;
  if (sch != null) {
    if (sch < 5) add('rot', `nur ${lageHM_(sch)} Schlaf`, 'schlaf');
    else if (sch < 6.5) add('gelb', `${lageHM_(sch)} Schlaf`, 'schlaf');
    else add('gruen', `${lageHM_(sch)} Schlaf`, 'schlaf');
  }
  const rp = h.ruhepuls, rpB = q ? lageBaseline_(health, q, 'ruhepuls') : null;
  if (rp != null && rpB != null) {
    const diff = rp - rpB;
    if (diff >= 5) add('rot', `Ruhepuls ${rp}, ${Math.round(diff)} über dem Schnitt`, 'ruhepuls');
    else if (diff >= 3) add('gelb', `Ruhepuls ${rp}, ${Math.round(diff)} über dem Schnitt`, 'ruhepuls');
    else add('gruen', `Ruhepuls ${rp} normal`, 'ruhepuls');
  }
  const hrv = h.hrv, hrvB = q ? lageBaseline_(health, q, 'hrv') : null;
  if (hrv != null && hrvB != null) {
    const f = hrv / hrvB;
    if (f <= 0.8) add('rot', `HRV ${Math.round((1 - f) * 100)} Prozent unter dem Schnitt`, 'hrv');
    else if (f <= 0.9) add('gelb', `HRV ${Math.round((1 - f) * 100)} Prozent unter dem Schnitt`, 'hrv');
    else add('gruen', 'HRV normal', 'hrv');
  }
  const form = training[d] || training[lageTag_(d, -1)] || null;
  if (form && form.tsb != null) {
    if (form.tsb < -25) add('rot', `Form ${lageVorzeichen_(form.tsb)}, stark belastet`, 'tsb');
    else if (form.tsb < -10) add('gelb', `Form ${lageVorzeichen_(form.tsb)}, belastet`, 'tsb');
    else add('gruen', `Form ${lageVorzeichen_(form.tsb)}`, 'tsb');
  }
  const bewertet = gruende.filter((g) => g.feld);   // Messwerte; Dienst allein ergibt noch keine Einschätzung
  const stufe = bewertet.length ? lageMaxStufe_(gruende) : null;
  return {
    stufe, gruende, stand: q,
    werte: { schlafH: sch != null ? sch : null, ruhepuls: rp != null ? rp : null, ruhepulsSchnitt: rpB != null ? Math.round(rpB) : null,
      hrv: hrv != null ? hrv : null, hrvSchnitt: hrvB != null ? Math.round(hrvB) : null,
      ctl: form ? form.ctl : null, atl: form ? form.atl : null, tsb: form ? form.tsb : null },
  };
}

function lageBaseline_(health, d, key) {
  const vals = [];
  for (let i = 1; i <= 28; i++) {
    const v = (health[lageTag_(d, -i)] || {})[key];
    if (v != null) vals.push(v);
  }
  return vals.length >= 5 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
}

/* ---------- Service (Moppedtagebuch) ---------- */

// Gleiche Rechnung wie computeCurrentKm / computeServiceStatus im Moppedtagebuch (src/utils/format.js)
function lageService_(d, m) {
  const tech = m.tech || {};
  const maxKm = (liste) => (liste || []).reduce((mx, x) => Math.max(mx, lageParseKm_(x.km)), 0);
  const kmStand = Math.max(lageParseKm_(tech.currentKm), maxKm(m.service), maxKm(m.finance));
  const naechsterKm = lageParseKm_(tech.nextServiceDue);
  const logs = (m.service || []).slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  const naechstesDatum = lageIsoDatum_((logs.find((l) => l.nextDue) || {}).nextDue);
  const restKm = naechsterKm ? naechsterKm - kmStand : null;
  const restTage = naechstesDatum ? Math.round((lageTs_(naechstesDatum, 0) - lageTs_(d, 0)) / 1440) : null;
  let stufe = 'unbekannt';
  if (restKm !== null || restTage !== null) {
    stufe = 'ok';
    if ((restKm !== null && restKm <= LAGE_MOPPED.WARN_KM) || (restTage !== null && restTage <= LAGE_MOPPED.WARN_TAGE)) stufe = 'bald';
    if ((restKm !== null && restKm <= 0) || (restTage !== null && restTage < 0)) stufe = 'faellig';
  }
  return { kmStand: kmStand || null, naechsterKm: naechsterKm || null, restKm, naechstesDatum, restTage, stufe };
}
function lageParseKm_(v) {
  if (v === null || v === undefined) return 0;
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return 0;   // Datum, kein KM-Wert
  return parseInt(s.replace(/\D/g, ''), 10) || 0;
}
function lageIsoDatum_(v) {   // „2027-04-01“ oder „1.4.2027“ → „2027-04-01“
  if (!v) return null;
  const s = String(v);
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
}

/* ---------- HU & AU (Moppedtagebuch) ---------- */

// Gleiche Rechnung wie computeHuAuStatus im Moppedtagebuch (src/utils/format.js)
function lageHuAu_(d, m) {
  const tech = (m && m.tech) || {};
  const raw = tech.nextHuAu !== undefined ? tech.nextHuAu : LAGE_MOPPED.DEFAULT_HU_AU;
  const parsed = lageParseHuAu_(raw);
  if (!parsed) return { monatJahr: null, monatText: null, faelligBis: null, restMonate: null, restTage: null, stufe: 'unbekannt' };
  const p = d.split('-').map(Number);
  const restMonate = (parsed.jahr - p[0]) * 12 + (parsed.monat - p[1]);
  const restTage = Math.round((lageTs_(parsed.faelligBis, 0) - lageTs_(d, 0)) / 1440);
  let stufe = 'ok';
  if (restMonate < 0 || restTage < 0) stufe = 'faellig';
  else if (restMonate <= LAGE_MOPPED.HU_AU_WARN_MONATE) stufe = 'bald';
  return {
    monatJahr: parsed.monatJahr,
    monatText: parsed.monatText,
    faelligBis: parsed.faelligBis,
    restMonate,
    restTage,
    stufe,
  };
}
function lageParseHuAu_(v) {   // „04/2027“, „2027-04“, „04.2027“, „2027-04-30“ → { jahr, monat, monatJahr, monatText, faelligBis }
  if (!v) return null;
  const s = String(v).trim();
  if (!s) return null;
  let monat = 0, jahr = 0;
  let m = s.match(/^(\d{1,2})\s*[/.-]\s*(\d{4})$/);
  if (m) { monat = Number(m[1]); jahr = Number(m[2]); }
  else if ((m = s.match(/^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2})?$/))) { jahr = Number(m[1]); monat = Number(m[2]); }
  else if ((m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/))) { monat = Number(m[2]); jahr = Number(m[3]); }
  if (monat < 1 || monat > 12 || jahr < 2000 || jahr > 2100) return null;
  const mm = String(monat).padStart(2, '0');
  const letzterTag = new Date(Date.UTC(jahr, monat, 0)).getUTCDate();
  return {
    jahr,
    monat,
    monatJahr: `${mm}/${jahr}`,
    monatText: `${LAGE_MONAT[monat - 1]} ${jahr}`,
    faelligBis: `${jahr}-${mm}-${String(letzterTag).padStart(2, '0')}`,
  };
}

/* ---------- Wetter ---------- */

function lageWetter_(d, w) {
  const hourly = w.hourly || {}, daily = w.daily || {};
  const stunden = (hourly.time || []).map((t, i) => ({
    datum: t.slice(0, 10), min: lageMin_(t.slice(11, 16)),
    temp: (hourly.temperature_2m || [])[i], regenP: (hourly.precipitation_probability || [])[i],
    regen: (hourly.precipitation || [])[i], schnee: (hourly.snowfall || [])[i],
    boeen: (hourly.wind_gusts_10m || [])[i], code: (hourly.weather_code || [])[i],
  }));
  const di = (daily.time || []).indexOf(d);
  const sonnenaufgang = di >= 0 && daily.sunrise ? daily.sunrise[di].slice(11, 16) : null;
  const sonnenuntergang = di >= 0 && daily.sunset ? daily.sunset[di].slice(11, 16) : null;
  const tag = stunden.filter((s) => s.datum === d && s.min >= 8 * 60 && s.min <= 20 * 60);
  return {
    ort: LAGE.ORT.name, sonnenaufgang, sonnenuntergang,
    tag: lageWetterZusammenfassung_(tag),
    _stunden: stunden,
  };
}

function lageWetterZusammenfassung_(liste) {
  const zahl = (arr) => arr.filter((v) => typeof v === 'number' && isFinite(v));
  const t = zahl(liste.map((s) => s.temp)), p = zahl(liste.map((s) => s.regenP)), r = zahl(liste.map((s) => s.regen));
  const b = zahl(liste.map((s) => s.boeen)), sn = zahl(liste.map((s) => s.schnee));
  const codes = zahl(liste.map((s) => s.code));
  return {
    tempMin: t.length ? Math.round(Math.min.apply(null, t)) : null,
    tempMax: t.length ? Math.round(Math.max.apply(null, t)) : null,
    regenProzent: p.length ? Math.max.apply(null, p) : null,
    regenMm: r.length ? Math.round(r.reduce((x, y) => x + y, 0) * 10) / 10 : null,
    schneeCm: sn.length ? Math.round(sn.reduce((x, y) => x + y, 0) * 10) / 10 : null,
    boeen: b.length ? Math.round(Math.max.apply(null, b)) : null,
    code: codes.length ? lageWichtigsterCode_(codes) : null,
    text: codes.length ? lageWetterText_(lageWichtigsterCode_(codes)) : null,
  };
}

// „wichtigstes“ Wetter: Gewitter > Schnee > Regen > Niesel > Nebel > Wolken > klar (häufigster Code innerhalb der höchsten Gruppe)
function lageWichtigsterCode_(codes) {
  const rang = (c) => (c >= 95 ? 7 : (c >= 71 && c <= 77) || c === 85 || c === 86 ? 6 : (c >= 61 && c <= 67) || (c >= 80 && c <= 82) ? 5 : c >= 51 && c <= 57 ? 4 : c === 45 || c === 48 ? 3 : c >= 1 ? 2 : 1);
  // nur „wichtig“, wenn es mindestens 2 Stunden betrifft; sonst überwiegt das häufigste Wetter
  const zaehl = {};
  codes.forEach((c) => (zaehl[c] = (zaehl[c] || 0) + 1));
  const kandidaten = Object.keys(zaehl).map(Number).filter((c) => zaehl[c] >= 2);
  const pool = kandidaten.length ? kandidaten : Object.keys(zaehl).map(Number);
  pool.sort((a, b) => rang(b) - rang(a) || zaehl[b] - zaehl[a]);
  return pool[0];
}

function lageWetterText_(c) {
  if (c === 0) return 'klar';
  if (c === 1) return 'überwiegend sonnig';
  if (c === 2) return 'teils bewölkt';
  if (c === 3) return 'bedeckt';
  if (c === 45 || c === 48) return 'Nebel';
  if (c >= 51 && c <= 57) return 'Nieselregen';
  if (c >= 61 && c <= 67) return c >= 66 ? 'gefrierender Regen' : 'Regen';
  if (c >= 71 && c <= 77) return 'Schnee';
  if (c >= 80 && c <= 82) return 'Regenschauer';
  if (c === 85 || c === 86) return 'Schneeschauer';
  if (c >= 95) return 'Gewitter';
  return 'wechselhaft';
}

/* ---------- Fahrtag-Ampel ---------- */

function lageFahrtag_(d, jetzt, dienst, plan, erholung, wetter, wetterFehler, service, huAu) {
  const F = LAGE.FAHRT;
  const gruende = [];
  const add = (stufe, text) => gruende.push({ stufe, text });
  const monat = Number(d.slice(5, 7));

  if (F.saisonMonate && F.saisonMonate.indexOf(monat) < 0) {
    add('rot', 'außerhalb der Saison');
    return { stufe: 'rot', fenster: null, gruende };
  }
  // 1) Zeitfenster: Tageslicht minus Dienste (Sonnenzeiten vom Wetterdienst, sonst Richtwerte für München)
  const sonne = LAGE_SONNE_MUENCHEN[monat - 1];
  const auf = lageMin_((wetter && wetter.sonnenaufgang) || sonne[0]) + F.abSonnenaufgangMin;
  const unter = lageMin_((wetter && wetter.sonnenuntergang) || sonne[1]);
  const sperren = [];
  if (jetzt != null) sperren.push([0, jetzt]);
  if (dienst.nachNacht) sperren.push([0, lageMin_(F.nachNachtdienstAb)]);
  (dienst.heute || []).forEach((x) => {
    const s = lageMin_(x.start);
    const e = x.endeDatum && x.endeDatum > d ? 24 * 60 : lageMin_(x.ende);
    if (x.art === 'nacht') sperren.push([s - F.vorNachtdienstMin, 24 * 60]);
    else sperren.push([s - F.vorDienstMin, e + F.nachDienstMin]);
  });
  const frei = lageFreiIntervalle_([auf, unter], sperren);
  const fenster = frei.sort((a, b) => (b[1] - b[0]) - (a[1] - a[0]))[0] || null;
  const fensterMin = fenster ? fenster[1] - fenster[0] : 0;

  if (!fenster || fensterMin < F.fensterMinStunden * 60) {
    let warum = 'kein ausreichendes Zeitfenster bei Tageslicht';
    if (dienst.nachNacht) warum += ' nach dem Nachtdienst';
    else if ((dienst.heute || []).length) warum += ' neben dem Dienst';
    else if (jetzt != null && jetzt > unter - F.fensterMinStunden * 60) warum = 'zu spät für eine Ausfahrt bei Tageslicht';
    add('rot', warum);
    return { stufe: 'rot', fenster: fenster ? { von: lageHHMM_(fenster[0]), bis: lageHHMM_(fenster[1]) } : null, gruende, wetter: null };
  }

  const fensterOut = { von: lageHHMM_(lageAuf15_(fenster[0])), bis: lageHHMM_(lageAb15_(fenster[1])), stunden: Math.round(fensterMin / 6) / 10 };
  if (!wetter) {
    add('gelb', 'das Wetter ist unbekannt' + (wetterFehler ? `, ${wetterFehler}` : ''));
    return { stufe: 'gelb', fenster: fensterOut, wetter: null, gruende };
  }

  // 2) Wetter im Fenster
  const st = wetter._stunden || [];
  const imFenster = st.filter((s) => s.datum === d && s.min + 60 > fenster[0] && s.min < fenster[1]);
  const fw = lageWetterZusammenfassung_(imFenster);
  const startTs = lageTs_(d, fenster[0]);
  const vorher12 = st.filter((s) => { const ts = lageTs_(s.datum, s.min); return ts < startTs && ts >= startTs - 12 * 60; });
  const vorher48 = st.filter((s) => { const ts = lageTs_(s.datum, s.min); return ts < startTs && ts >= startTs - 48 * 60; });
  const summe = (arr, k) => arr.reduce((x, s) => x + (typeof s[k] === 'number' ? s[k] : 0), 0);
  const nassVorher = summe(vorher12, 'regen');
  const schneeVorher = summe(vorher48, 'schnee');

  if (fw.tempMin != null) {
    if (fw.tempMin < F.tempRot) add('rot', `nur ${lageGrad_(fw.tempMin)}, Glättegefahr`);
    else if (fw.tempMin < F.tempGelb) add('gelb', `kalt mit ${lageGrad_(fw.tempMin)}, die Reifen werden kaum warm`);
  }
  if ((fw.schneeCm || 0) > 0 || schneeVorher > 0) add('rot', 'Schnee, Streusalz und Glätte auf den Straßen');
  if ((fw.regenProzent || 0) >= F.regenProzentRot || (fw.regenMm || 0) >= F.regenMmRot) add('rot', `Regen mit ${fw.regenProzent || 0} Prozent Wahrscheinlichkeit`);
  else if ((fw.regenProzent || 0) >= F.regenProzentGelb) add('gelb', `Schauerrisiko ${fw.regenProzent} Prozent`);
  if (nassVorher >= F.nassMm && !gruende.some((g) => /Regen|Schnee/.test(g.text))) add('gelb', 'Straßen vom Regen vorher vermutlich noch nass');
  if ((fw.boeen || 0) >= F.boeenRot) add('rot', `Sturmböen bis ${fw.boeen} Kilometer pro Stunde`);
  else if ((fw.boeen || 0) >= F.boeenGelb) add('gelb', `böig, bis ${fw.boeen} Kilometer pro Stunde`);
  if (fw.code === 45 || fw.code === 48) add('gelb', 'Nebel');
  if (fw.code != null && fw.code >= 95) add('rot', 'Gewitter');

  // 3) Mensch: Schlaf und Erholung
  const sch = erholung.werte.schlafH;
  if (sch != null && sch < F.schlafRot) add('rot', `nur ${lageHM_(sch)} Schlaf, zu müde fürs Motorrad`);
  else if (erholung.stufe === 'rot') add('gelb', 'schlecht erholt, Konzentration im Blick behalten');
  if (dienst.nachNacht) add('gelb', 'nach dem Nachtdienst erst ausschlafen');
  if ((dienst.heute || []).some((x) => x.art === 'nacht')) add('gelb', 'heute Nacht Dienst, rechtzeitig zurück sein');

  // 4) Maschine: überfälliger Service oder überfällige HU/AU
  if (service && service.stufe === 'faellig') add('gelb', 'der Service ist überfällig');
  if (huAu && huAu.stufe === 'faellig') add('gelb', 'HU und AU sind überfällig');

  // 5) Training: blockiert nicht (Zwift geht auch abends), nur Hinweis
  if (plan.vorhanden && !plan.ruhetag && !(plan.erledigt || []).length && plan.intensiv) add('info', 'harte Einheit im Plan, die Ausfahrt danach entspannt halten');
  if (plan.vorhanden && plan.ruhetag) add('info', 'Ruhetag im Trainingsplan');

  const stufe = lageMaxStufe_(gruende);
  if (stufe === 'gruen') {
    add('gruen', `${fw.text || 'trocken'}, ${lageSpanne_(fw.tempMin, fw.tempMax)}`);
  }
  return {
    stufe,
    fenster: fensterOut,
    wetter: fw,
    gruende,
  };
}

// Zieht die Sperrzeiten von einem Intervall ab: [[von,bis], …] in Minuten
function lageFreiIntervalle_(basis, sperren) {
  let frei = [basis.slice()];
  sperren.forEach(([s, e]) => {
    const neu = [];
    frei.forEach(([a, b]) => {
      if (e <= a || s >= b) { neu.push([a, b]); return; }
      if (s > a) neu.push([a, s]);
      if (e < b) neu.push([e, b]);
    });
    frei = neu;
  });
  return frei.filter(([a, b]) => b > a);
}

/* ---------- Sprechtext (ca. 30 Sekunden) ---------- */

function lageSprechtext_(lage, jetzt) {
  const s = [];
  const d = lage.datum;
  const gruss = jetzt == null || jetzt < 11 * 60 ? 'Guten Morgen' : jetzt < 18 * 60 ? 'Hallo' : 'Guten Abend';
  // Uhrzeit gleich am Anfang (nur bei der heutigen Lage); „19:36 Uhr“ liest Siri als „neunzehn Uhr sechsunddreißig“
  const zeit = jetzt != null ? `Es ist ${lageUhr_(lageHHMM_(jetzt))}. ` : '';
  s.push(`${gruss}, ${LAGE.ANREDE}. ${zeit}${lageDatumText_(d)}.`);

  // Dienst
  const di = lage.dienst;
  const teile = [];
  if (di.nachNacht) teile.push(`Der Nachtdienst bis ${lageUhr_(di.nachNacht.ende)} liegt hinter dir`);
  di.heute.forEach((x) => {
    const n = lageDienstName_(x);
    const ort = lageOrt_(x.ort);
    if (x.art === 'nacht') teile.push(`Heute Nacht ${lageSprechKuerzel_(n.kuerzel)}, ab ${lageUhr_(x.start)}${ort ? ' in ' + ort : ''}`);
    else teile.push(`Heute ${lageSprechKuerzel_(n.kuerzel)}, ${n.name}, von ${lageUhr_(x.start)} bis ${lageUhr_(x.ende)}${ort ? ' in ' + ort : ''}`);
  });
  if (!di.heute.length) {
    let t = di.nachNacht ? 'Danach frei' : 'Heute dienstfrei';
    if (di.naechster) {
      const n = lageDienstName_(di.naechster);
      const wann = di.naechster.inTagen === 1 ? 'morgen' : di.naechster.inTagen === 2 ? 'übermorgen' : 'am ' + LAGE_WOCHENTAG[lageWochentag_(di.naechster.datum)];
      t += `. Nächster Dienst ${wann}: ${lageSprechKuerzel_(n.kuerzel)}, ${n.name}, ab ${lageUhr_(di.naechster.start)}`;
    }
    teile.push(t);
  }
  s.push(teile.join('. ') + '.');

  // Training
  const p = lage.plan;
  if ((p.erledigt || []).length) {
    const min = p.erledigt.reduce((x, a) => x + (a.dauerMin || 0), 0);
    s.push(`Training heute schon erledigt, ${min} Minuten.`);
  } else if (!p.vorhanden) {
    s.push('Kein Training im Plan.');
  } else if (p.ruhetag) {
    s.push('Trainingsplan: Ruhetag.');
  } else {
    let t = `Training: ${lageSprechName_(p.name)}`;
    if (p.dauerMin) t += `, ${p.dauerMin} Minuten`;
    if (p.watt) t += ` bei ${p.watt.replace('/', ' bis ')} Watt`;
    s.push(t + '.');
  }

  // Erholung
  const e = lage.erholung;
  if (e.stufe) {
    const urteil = { gruen: 'gut erholt', gelb: 'eingeschränkt erholt', rot: 'schlecht erholt' }[e.stufe];
    const det = [];
    if (e.werte.schlafH != null) det.push(`Schlaf: ${lageHM_(e.werte.schlafH)}`);
    // Auffällige Messwerte nennen; der Dienst wurde oben schon gesagt und kommt nur, wenn er allein die Stufe trägt
    e.gruende.filter((g) => g.feld && g.feld !== 'schlaf' && g.stufe !== 'gruen').forEach((g) => det.push(g.text));
    if (e.stufe !== 'gruen' && !e.gruende.some((g) => g.feld && g.stufe === e.stufe)) {
      e.gruende.filter((g) => !g.feld && g.stufe === e.stufe).slice(0, 1).forEach((g) => det.push(g.text));
    }
    if (e.werte.tsb != null && !det.some((x) => /^Form/.test(x))) det.push(`Deine Form liegt bei ${lageVorzeichen_(e.werte.tsb)} Punkten`);
    // kurze Einzelsätze: Siri macht nach einem Punkt eine hörbare Pause, nach einem Komma kaum
    let t = `Du bist ${urteil}.${det.length ? ' ' + det.map(lageGross_).join('. ') + '.' : ''}`;
    if (p.vorhanden && !p.ruhetag && !(p.erledigt || []).length) {
      if (e.stufe === 'rot') t += ' Heute lieber Ruhetag oder nur ganz locker.';
      else if (e.stufe === 'gelb' && p.intensiv) t += ' Die Intensität besser reduzieren.';
    }
    s.push(t);
  } else {
    s.push('Für die Erholung fehlen noch Daten.');
  }

  // Wetter
  const w = lage.wetter;
  if (w && w.tag && w.tag.tempMin != null) {
    let t = `Wetter in ${w.ort}: ${w.tag.text || 'wechselhaft'}, ${lageSpanne_(w.tag.tempMin, w.tag.tempMax)}`;
    if ((w.tag.regenProzent || 0) >= 20) t += `, Regenrisiko ${w.tag.regenProzent} Prozent`;
    if ((w.tag.boeen || 0) >= 40) t += `, Böen bis ${w.tag.boeen} Kilometer pro Stunde`;
    s.push(t + '.');
  } else {
    s.push('Das Wetter konnte ich nicht abrufen.');
  }

  // Fahrtag-Ampel
  const f = lage.fahrtag;
  const wichtig = f.gruende.filter((g) => g.stufe === f.stufe && g.stufe !== 'gruen').map((g) => g.text).slice(0, 2);
  if (f.stufe === 'gruen') {
    s.push(`Fahrtag-Ampel: Grün. Die Versys darf raus, am besten zwischen ${lageUhr_(f.fenster.von)} und ${lageUhr_(f.fenster.bis)}.`);
  } else if (f.stufe === 'gelb') {
    s.push(`Fahrtag-Ampel: Gelb. Fahren geht${f.fenster ? ` zwischen ${lageUhr_(f.fenster.von)} und ${lageUhr_(f.fenster.bis)}` : ''}, aber: ${wichtig.join(' und ')}.`);
  } else {
    s.push(`Fahrtag-Ampel: Rot. ${lageGross_(wichtig.join(' und '))}.`);
  }

  // Service & HU/AU der Versys
  const sv = lage.service;
  const hu = lage.huAu;
  const teileM = [];
  if (sv && sv.stufe !== 'unbekannt') {
    if (sv.restKm !== null) {
      if (sv.restKm <= 0) teileM.push(`Achtung: Der Service ist seit ${lageZahl_(-sv.restKm)} Kilometern überfällig.`);
      else if (sv.restKm <= LAGE_MOPPED.WARN_KM) teileM.push(`Hinweis: Nur noch ${lageZahl_(sv.restKm)} Kilometer bis zum Service, am besten jetzt einen Termin machen.`);
      else teileM.push(`Bis zum nächsten Service noch ${lageZahl_(sv.restKm)} Kilometer.`);
    }
    if (sv.restTage !== null && sv.restTage <= LAGE_MOPPED.WARN_TAGE) {
      teileM.push(sv.restTage < 0 ? `Der Service-Termin ist seit ${-sv.restTage} Tagen fällig.` :
        sv.restTage === 0 ? 'Der Service-Termin ist heute fällig.' : `Der Service-Termin ist in ${sv.restTage} Tagen fällig.`);
    }
  }
  if (hu && hu.stufe !== 'unbekannt') {
    if (hu.stufe === 'faellig') {
      const m = Math.abs(hu.restMonate || 0);
      teileM.push(`Achtung: H U und A U sind seit ${m <= 1 ? 'einem Monat' : m + ' Monaten'} überfällig.`);
    } else if (hu.restMonate === 0) {
      teileM.push('Hinweis: H U und A U sind diesen Monat fällig, bitte zeitnah einen Termin machen.');
    } else if (hu.stufe === 'bald') {
      teileM.push(`Hinweis: H U und A U sind im ${hu.monatText} fällig, am besten jetzt einen Termin machen.`);
    } else {
      teileM.push(`Die nächste H U und A U ist im ${hu.monatText} fällig.`);
    }
  }
  if (teileM.length) {
    s.push(teileM.join(' '));
  } else if (lage.service && lage.service.fehler && lage.service.fehler !== 'keine Daten') {
    s.push('Das Moppedtagebuch war nicht erreichbar.');
  }
  // Jeder Abschnitt in eine eigene Zeile: Siri setzt bei Zeilenumbrüchen eine längere Pause
  return s.filter(Boolean).join('\n');
}

/* ---------- kleine Helfer (rein) ---------- */

function lageTag_(k, n) {
  const p = k.split('-').map(Number);
  const dt = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
  return dt.toISOString().slice(0, 10);
}
function lageWochentag_(k) { const p = k.split('-').map(Number); return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay(); }
function lageDatumText_(k) { const p = k.split('-').map(Number); return `${LAGE_WOCHENTAG[lageWochentag_(k)]}, ${p[2]}. ${LAGE_MONAT[p[1] - 1]}`; }
function lageMin_(hhmm) { if (!hhmm) return null; const p = String(hhmm).split(':').map(Number); return p[0] * 60 + (p[1] || 0); }
function lageHHMM_(m) { const x = Math.max(0, Math.min(24 * 60, Math.round(m))); return String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0'); }
function lageTs_(datum, min) { const p = datum.split('-').map(Number); return Date.UTC(p[0], p[1] - 1, p[2]) / 60000 + min; }
function lageUhr_(hhmm) {   // „06:54“ → „6:54 Uhr“, „14:00“ → „14 Uhr“
  const p = String(hhmm || '').split(':');
  const h = Number(p[0]), m = Number(p[1] || 0);
  return m ? `${h}:${String(m).padStart(2, '0')} Uhr` : `${h} Uhr`;
}
function lageHM_(h) {        // 7.33 → „7 Stunden und 20 Minuten“ (endet nie auf einer Zahl → Siri liest keine Ordnungszahl)
  const min = Math.round(h * 60), st = Math.floor(min / 60), r = min % 60;
  const std = st === 1 ? 'eine Stunde' : `${st} Stunden`;
  if (!st) return `${r} Minuten`;
  return r ? `${std} und ${r === 1 ? 'eine Minute' : r + ' Minuten'}` : std;
}
// Trainingsnamen sprechfest: „GA1“ → „G A eins“, „VO2max“ → „V O zwei max“, „3x3“ → „3 mal 3“, „6x45s“ → „6 mal 45 Sekunden“
function lageSprechName_(name) {
  return String(name || '')
    .replace(/(\d+)\s*[x×]\s*(\d+)\s*s\b/g, '$1 mal $2 Sekunden')
    .replace(/(\d+)\s*[x×]\s*(\d+)/g, '$1 mal $2')
    .replace(/\b([A-ZÄÖÜ]{1,4}\d+)([a-z]*)\b/g, (m, kern, rest) => lageSprechKuerzel_(kern) + (rest ? ' ' + rest : ''));
}
// Dienstkürzel für die Sprachausgabe: mit Ziffer buchstabieren („RT1M“ → „R T eins M“), sonst unverändert („RNM“)
function lageSprechKuerzel_(k) {
  const z = ['null', 'eins', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben', 'acht', 'neun'];
  return /\d/.test(k || '') ? String(k).split('').map((c) => (/\d/.test(c) ? z[Number(c)] : c)).join(' ') : k;
}
function lageGrad_(t, ohneEinheit) {
  if (t == null) return '–';
  const z = t < 0 ? `minus ${Math.abs(t)}` : String(t);
  return ohneEinheit ? z : `${z} Grad`;
}
function lageSpanne_(a, b) { return a === b ? lageGrad_(a) : `${lageGrad_(a, true)} bis ${lageGrad_(b)}`; }
function lageAuf15_(m) { return Math.ceil(m / 15) * 15; }
function lageAb15_(m) { return Math.floor(m / 15) * 15; }
function lageZahl_(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.'); }   // 6216 → „6.216“
function lageVorzeichen_(x) { const r = Math.round(x); return r < 0 ? `minus ${Math.abs(r)}` : r > 0 ? `plus ${r}` : 'null'; }
function lageOrt_(ort) { return String(ort || '').replace(/^Wache\s+/i, '').trim(); }
function lageGross_(t) { return t ? t.charAt(0).toUpperCase() + t.slice(1) : t; }
function lageMaxStufe_(gruende) {
  return gruende.reduce((m, g) => (LAGE_STUFE[g.stufe] != null && LAGE_STUFE[g.stufe] > LAGE_STUFE[m] ? g.stufe : m), 'gruen');
}
