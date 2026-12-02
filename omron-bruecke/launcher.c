/*
 * Mini-Starter für OmronBruecke.app (macOS CoreBluetooth TCC-konform).
 *
 * macOS verlangt für Bluetooth-Zugriff aus einem Hintergrunddienst (launchd)
 * ein signiertes .app-Bundle mit NSBluetoothAlwaysUsageDescription in der
 * Info.plist. Dieser Starter bettet Python3.framework direkt im Prozess ein
 * (kein execv), sodass macOS die Bluetooth-Berechtigung sauber an
 * OmronBruecke.app bindet.
 */

#include <Python.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef OMRON_SCRIPT_PATH
#error "OMRON_SCRIPT_PATH muss beim Kompilieren gesetzt sein"
#endif

#ifndef OMRON_SITE_PATH
#error "OMRON_SITE_PATH muss beim Kompilieren gesetzt sein"
#endif

#ifndef OMRON_MODULE_DIR
#error "OMRON_MODULE_DIR muss beim Kompilieren gesetzt sein"
#endif

#ifndef OMRON_PYTHON_HOME
#error "OMRON_PYTHON_HOME muss beim Kompilieren gesetzt sein"
#endif

int main(int argc, char *argv[]) {
    char pythonpath[4096];
    snprintf(pythonpath, sizeof(pythonpath), "%s:%s", OMRON_SITE_PATH, OMRON_MODULE_DIR);
    setenv("PYTHONPATH", pythonpath, 1);
    setenv("PYTHONHOME", OMRON_PYTHON_HOME, 1);
    setenv("PYTHONUNBUFFERED", "1", 1);

    /* Ohne Argumente (z. B. beim Doppelklick / open OmronBruecke.app) → "daemon" starten */
    int extra = (argc > 1) ? (argc - 1) : 1;
    char **py_argv = (char **)calloc((size_t)(extra + 2), sizeof(char *));
    if (!py_argv) return 1;

    py_argv[0] = argv[0];
    py_argv[1] = (char *)OMRON_SCRIPT_PATH;
    if (argc > 1) {
        for (int i = 1; i < argc; i++) {
            py_argv[i + 1] = argv[i];
        }
    } else {
        py_argv[2] = (char *)"daemon";
    }

    int rc = Py_BytesMain(extra + 2, py_argv);
    free(py_argv);
    return rc;
}
