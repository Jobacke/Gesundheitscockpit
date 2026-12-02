#!/usr/bin/env python3
"""
Erzeugt und signiert den Apple-Kurzbefehl „Blutdruck nach Health.shortcut“.

Ablauf des Kurzbefehls auf dem iPhone:
  1. Ruft neue, noch nicht nach Apple Health übertragene Blutdruck-Messungen
     vom Gesundheitscockpit-Empfänger ab (GET …&bd=neu).
  2. Falls neue Messungen vorliegen, protokolliert er jede Einzelmessung mit
     exaktem Zeitstempel direkt in Apple Health:
       • Blutdruck (Systolisch + Diastolisch in mmHg)
       • Herzfrequenz (Puls in Schläge/Min, falls > 0)
  3. Quittiert die übertragenen Messungen beim Empfänger (GET …&bd=ack&ids=…),
     sodass niemals Duplikate entstehen.

Hinweis: Die Empfänger-URL wird automatisch aus ~/.omron-bruecke/einstellungen.json
gelesen (falls vorhanden) und bleibt lokal – die erzeugte .shortcut-Datei steht in
.gitignore und landet niemals im öffentlichen GitHub-Repo.
"""

import argparse
import json
import os
import plistlib
import subprocess
import sys
import uuid

ORDNER = os.path.dirname(os.path.abspath(__file__))
EINST = os.path.expanduser("~/.omron-bruecke/einstellungen.json")
PLATZHALTER_URL = "https://script.google.com/macros/s/DEINE_ID/exec?key=DEIN_SCHLUESSEL"


def _uid() -> str:
    return str(uuid.uuid4()).upper()


def _action_output(output_uuid: str, name: str, coercion: str = None) -> dict:
    val = {
        "Type": "ActionOutput",
        "OutputUUID": output_uuid,
        "OutputName": name,
    }
    if coercion:
        val["Aggrandizements"] = [
            {
                "Type": "WFCoercionVariableAggrandizement",
                "CoercionItemClass": coercion,
            }
        ]
    return {
        "Value": val,
        "WFSerializationType": "WFTextTokenAttachment",
    }


def _repeat_item() -> dict:
    return {
        "Value": {
            "Type": "Variable",
            "VariableName": "Repeat Item",
        },
        "WFSerializationType": "WFTextTokenAttachment",
    }


def _text_token_string(parts: list) -> dict:
    """
    Baut einen WFTextTokenString aus Strings und Attachment-Dicts (ohne äußeren WFSerializationType).
    """
    text = []
    attachments = {}
    pos = 0
    for p in parts:
        if isinstance(p, str):
            text.append(p)
            pos += len(p)
        else:
            attachments[f"{{{pos}, 1}}"] = p
            text.append("\ufffc")
            pos += 1
    return {
        "Value": {
            "attachmentsByRange": attachments,
            "string": "".join(text),
        },
        "WFSerializationType": "WFTextTokenString",
    }


def _named_var_attachment(var_name: str) -> dict:
    return {
        "Value": {
            "Type": "Variable",
            "VariableName": var_name,
        },
        "WFSerializationType": "WFTextTokenAttachment",
    }


def _quantity_var(var_name: str, unit: str) -> dict:
    # Exaktes Apple-iOS-Schema (verifiziert gegen iPhoneOS 26.2+ HealthKit-Referenz):
    # Magnitude als WFTextTokenString mit {0, 1}-Variable-Attachment.
    return {
        "WFSerializationType": "WFQuantityFieldValue",
        "Value": {
            "Unit": unit,
            "Magnitude": _text_token_string([
                {
                    "Type": "Variable",
                    "VariableName": var_name,
                }
            ]),
        },
    }


def _quantity_unit_only(unit: str) -> dict:
    return {
        "WFSerializationType": "WFQuantityFieldValue",
        "Value": {
            "Unit": unit,
        },
    }


def workflow_bauen(empfaenger_url: str) -> dict:
    u_url = _uid()
    u_get = _uid()
    u_dict = _uid()
    u_anzahl = _uid()
    u_messungen = _uid()
    u_sys = _uid()
    u_dia = _uid()
    u_puls = _uid()
    u_iso = _uid()
    u_datum = _uid()
    u_ids = _uid()

    g_if_anzahl = _uid()
    g_repeat = _uid()
    g_if_puls = _uid()

    actions = [
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.comment",
            "WFWorkflowActionParameters": {
                "WFCommentActionText": (
                    "Holt neue Blutdruck-Messungen der Omron-Mac-Brücke vom Gesundheitscockpit-Empfänger "
                    "und protokolliert sie duplikatfrei in Apple Health. "
                    "Als iOS-Automation (Sofort ausführen, ohne Bestätigung) z. B. beim Laden oder zu festen Zeiten starten."
                ),
            },
        },
        # 1) Empfänger-URL
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.gettext",
            "WFWorkflowActionParameters": {
                "UUID": u_url,
                "WFTextActionText": empfaenger_url,
            },
        },
        # 2) GET ?bd=neu
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.downloadurl",
            "WFWorkflowActionParameters": {
                "UUID": u_get,
                "WFHTTPMethod": "GET",
                "WFURL": _text_token_string([
                    {"Type": "ActionOutput", "OutputUUID": u_url, "OutputName": "Text"},
                    "&bd=neu",
                ]),
            },
        },
        # 3) JSON → Wörterbuch
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.detect.dictionary",
            "WFWorkflowActionParameters": {
                "UUID": u_dict,
                "WFInput": _action_output(u_get, "Inhalte von URL"),
            },
        },
        # 4) anzahl auslesen
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.getvalueforkey",
            "WFWorkflowActionParameters": {
                "UUID": u_anzahl,
                "WFDictionaryKey": "anzahl",
                "WFInput": _action_output(u_dict, "Wörterbuch"),
            },
        },
        # 5) Wenn anzahl > 0
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": g_if_anzahl,
                "WFControlFlowMode": 0,
                "WFCondition": 2,  # ist größer als
                "WFNumberValue": "0",
                "WFInput": {
                    "Type": "Variable",
                    "Variable": _action_output(u_anzahl, "Wörterbuchwert", coercion="WFNumberContentItem"),
                },
            },
        },
        # 6) Liste „messungen“ holen
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.getvalueforkey",
            "WFWorkflowActionParameters": {
                "UUID": u_messungen,
                "WFDictionaryKey": "messungen",
                "WFInput": _action_output(u_dict, "Wörterbuch"),
            },
        },
        # 7) Schleife über jede Messung
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.repeat.each",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": g_repeat,
                "WFControlFlowMode": 0,
                "WFInput": _action_output(u_messungen, "Wörterbuchwert"),
            },
        },
        # 7a) sys, dia, puls, datum aus Repeat Item lesen und als benannte Variablen speichern
        #     (erscheinen auf dem iPhone direkt mit klarem Namen in der Leiste über der Tastatur!)
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.getvalueforkey",
            "WFWorkflowActionParameters": {
                "UUID": u_sys,
                "WFDictionaryKey": "sys",
                "WFInput": _repeat_item(),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.setvariable",
            "WFWorkflowActionParameters": {
                "WFVariableName": "Systole",
                "WFInput": _action_output(u_sys, "Wörterbuchwert"),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.getvalueforkey",
            "WFWorkflowActionParameters": {
                "UUID": u_dia,
                "WFDictionaryKey": "dia",
                "WFInput": _repeat_item(),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.setvariable",
            "WFWorkflowActionParameters": {
                "WFVariableName": "Diastole",
                "WFInput": _action_output(u_dia, "Wörterbuchwert"),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.getvalueforkey",
            "WFWorkflowActionParameters": {
                "UUID": u_puls,
                "WFDictionaryKey": "puls",
                "WFInput": _repeat_item(),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.setvariable",
            "WFWorkflowActionParameters": {
                "WFVariableName": "Puls",
                "WFInput": _action_output(u_puls, "Wörterbuchwert"),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.getvalueforkey",
            "WFWorkflowActionParameters": {
                "UUID": u_iso,
                "WFDictionaryKey": "datum",
                "WFInput": _repeat_item(),
            },
        },
        # 7b) Datum (YYYY-MM-DD HH:mm:ss) in echtes Datum umwandeln & als „Messzeit“ speichern
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.date",
            "WFWorkflowActionParameters": {
                "UUID": u_datum,
                "WFDateActionMode": "Specified Date",
                "WFDateActionDate": _text_token_string([
                    {"Type": "ActionOutput", "OutputUUID": u_iso, "OutputName": "datum"},
                ]),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.setvariable",
            "WFWorkflowActionParameters": {
                "WFVariableName": "Messzeit",
                "WFInput": _action_output(u_datum, "Datum"),
            },
        },
        # 7c) Blutdruck Systolisch & Diastolisch getrennt (mit identischem Zeitstempel!) in Apple Health protokollieren
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.health.quantity.log",
            "WFWorkflowActionParameters": {
                "UUID": _uid(),
                "WFQuantitySampleType": "Systolic Blood Pressure",
                "WFQuantitySampleQuantity": _quantity_var("Systole", "mmHg"),
                "WFQuantitySampleAdditionalQuantity": _quantity_unit_only("mmHg"),
                "WFQuantitySampleDate": _named_var_attachment("Messzeit"),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.health.quantity.log",
            "WFWorkflowActionParameters": {
                "UUID": _uid(),
                "WFQuantitySampleType": "Diastolic Blood Pressure",
                "WFQuantitySampleQuantity": _quantity_var("Diastole", "mmHg"),
                "WFQuantitySampleAdditionalQuantity": _quantity_unit_only("mmHg"),
                "WFQuantitySampleDate": _named_var_attachment("Messzeit"),
            },
        },
        # 7d) Falls Puls > 0, auch Herzfrequenz protokollieren
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": g_if_puls,
                "WFControlFlowMode": 0,
                "WFCondition": 2,
                "WFNumberValue": "0",
                "WFInput": {
                    "Type": "Variable",
                    "Variable": {
                        "Value": {
                            "Type": "Variable",
                            "VariableName": "Puls",
                            "Aggrandizements": [
                                {
                                    "Type": "WFCoercionVariableAggrandizement",
                                    "CoercionItemClass": "WFNumberContentItem",
                                }
                            ],
                        },
                        "WFSerializationType": "WFTextTokenAttachment",
                    },
                },
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.health.quantity.log",
            "WFWorkflowActionParameters": {
                "UUID": _uid(),
                "WFQuantitySampleType": "Heart Rate",
                "WFQuantitySampleQuantity": _quantity_var("Puls", "count/min"),
                "WFQuantitySampleAdditionalQuantity": _quantity_unit_only("count/min"),
                "WFQuantitySampleDate": _named_var_attachment("Messzeit"),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": g_if_puls,
                "WFControlFlowMode": 2,
            },
        },
        # Ende Schleife
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.repeat.each",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": g_repeat,
                "WFControlFlowMode": 2,
            },
        },
        # 8) ids holen & beim Empfänger quittieren (GET ?bd=ack&ids=…)
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.getvalueforkey",
            "WFWorkflowActionParameters": {
                "UUID": u_ids,
                "WFDictionaryKey": "ids",
                "WFInput": _action_output(u_dict, "Wörterbuch"),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.downloadurl",
            "WFWorkflowActionParameters": {
                "WFHTTPMethod": "GET",
                "WFURL": _text_token_string([
                    {"Type": "ActionOutput", "OutputUUID": u_url, "OutputName": "Text"},
                    "&bd=ack&ids=",
                    {"Type": "ActionOutput", "OutputUUID": u_ids, "OutputName": "ids"},
                ]),
            },
        },
        # Ende Wenn anzahl > 0
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": g_if_anzahl,
                "WFControlFlowMode": 2,
            },
        },
    ]

    return {
        "WFWorkflowActions": actions,
        "WFWorkflowClientVersion": "2605.0.5",
        "WFWorkflowHasOutputFallback": False,
        "WFWorkflowHasShortcutInputVariables": False,
        "WFWorkflowIcon": {
            "WFWorkflowIconGlyphNumber": 59761,  # Herz-Symbol
            "WFWorkflowIconStartColor": 4282601983,  # Rot
        },
        "WFWorkflowImportQuestions": [],
        "WFWorkflowInputContentItemClasses": [],
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": ["NCWidget", "WatchKit"],
    }


def main():
    parser = argparse.ArgumentParser(description="Baut & signiert den Kurzbefehl „Blutdruck nach Health.shortcut“.")
    parser.add_argument("--url", help="Empfänger-URL (sonst aus ~/.omron-bruecke/einstellungen.json)")
    parser.add_argument("--vorlage", action="store_true", help="Platzhalter-URL verwenden statt echter URL")
    parser.add_argument("--ausgabe", default=os.path.join(ORDNER, "Blutdruck nach Health.shortcut"), help="Zielpfad der signierten Datei")
    parser.add_argument("--kein-finder", action="store_true", help="Finder-Fenster nicht öffnen")
    args = parser.parse_args()

    url = args.url
    if not url and not args.vorlage and os.path.exists(EINST):
        try:
            url = json.load(open(EINST, encoding="utf-8")).get("url", "").strip()
        except Exception:
            url = ""
    if not url:
        url = PLATZHALTER_URL
        print("  ℹ Keine gespeicherte URL gefunden – Platzhalter eingetragen (im Kurzbefehl ganz oben ersetzen).")
    else:
        print("  ✓ Persönliche Empfänger-URL aus ~/.omron-bruecke/einstellungen.json übernommen.")

    ziel = os.path.abspath(args.ausgabe)
    basis, ext = os.path.splitext(ziel)
    unsigniert = f"{basis}.unsigned{ext or '.shortcut'}"
    os.makedirs(os.path.dirname(ziel), exist_ok=True)
    with open(unsigniert, "wb") as f:
        plistlib.dump(workflow_bauen(url), f, fmt=plistlib.FMT_BINARY)

    try:
        res = subprocess.run(
            ["shortcuts", "sign", "--mode", "anyone", "--input", unsigniert, "--output", ziel],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0:
            raise RuntimeError(res.stderr.strip() or res.stdout.strip() or f"shortcuts sign Fehler ({res.returncode})")
        print(f"  ✓ Signierter Kurzbefehl erstellt: {ziel}")
    finally:
        if os.path.exists(unsigniert):
            os.remove(unsigniert)

    if not args.kein_finder:
        subprocess.run(["open", "-R", ziel], check=False)


if __name__ == "__main__":
    main()
