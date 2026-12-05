import type { BookLayoutFile } from './layoutFile';

export function indesignScriptFileName(): string {
  return 'Build Marathon Book.jsx';
}

export function buildIndesignScript(layout: BookLayoutFile): string {
  // These separators are legal JSON, but terminate string literals in ES3.
  const json = JSON.stringify(layout).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

  // ExtendScript reads a BOM-less .jsx as Latin-1/MacRoman, so any accented
  // runner name would be garbled and its file never found. Escaping every
  // non-ASCII code unit keeps the whole script 7-bit clean.
  return toAscii(`#target indesign
/* Build a new marathon book with linked artwork and toggleable artwork layers.
 * The complete layout is embedded below; keep the source PNGs in their folders.
 * Run this .jsx through File > Scripts > Other Script, or double-click it in
 * InDesign's Scripts panel. Choose the runners folder, then the buildings folder.
 * One Undo reverts the entire build. Red frames identify files to place by hand.
 */
(function () {
    var LAYOUT = ${json};

    if (!confirm("Build a new document with " + LAYOUT.totalPages + " pages?\\nYou will choose the RUNNERS folder, then the BUILDINGS folder.")) {
        return;
    }
    var runnersFolder = Folder.selectDialog("Choose the RUNNERS folder (" + LAYOUT.folders.runners + ")");
    if (!runnersFolder) {
        return;
    }
    var buildingsFolder = Folder.selectDialog("Choose the BUILDINGS folder (" + LAYOUT.folders.buildings + ")");
    if (!buildingsFolder) {
        return;
    }

    function build() {
        var previousRedraw = app.scriptPreferences.enableRedraw;
        var progress = null;
        var progressBar = null;
        var status = null;
        var runnersPlaced = 0;
        var buildingsPlaced = 0;
        var missing = [];
        var missingColor = null;
        var doc;

        function setMargins(preferences) {
            preferences.top = LAYOUT.page.margin;
            preferences.bottom = LAYOUT.page.margin;
            preferences.left = LAYOUT.page.margin;
            preferences.right = LAYOUT.page.margin;
        }

        function markMissing(rect, file) {
            // A bounds assignment can fail after place() succeeds. Clear any
            // partial placement so every failed file leaves an empty frame.
            while (rect.graphics.length > 0) {
                rect.graphics.item(0).remove();
            }
            if (!missingColor) {
                missingColor = doc.colors.add({
                    name: "Missing",
                    model: ColorModel.PROCESS,
                    space: ColorSpace.RGB,
                    colorValue: [255, 0, 0]
                });
            }
            rect.strokeColor = missingColor;
            // InDesign strokeWeight is always measured in points.
            rect.strokeWeight = 1;
            missing.push(file);
        }

        try {
            app.scriptPreferences.enableRedraw = false;
            var W = LAYOUT.page.width;
            var H = LAYOUT.page.height;
            doc = app.documents.add({
                documentPreferences: {
                    pageWidth: W + "in",
                    pageHeight: H + "in",
                    facingPages: true,
                    pagesPerDocument: LAYOUT.totalPages,
                    startPageNumber: 1
                }
            });
            doc.viewPreferences.horizontalMeasurementUnits = MeasurementUnits.INCHES;
            doc.viewPreferences.verticalMeasurementUnits = MeasurementUnits.INCHES;
            // Frame and image bounds must use the same origin as page.bounds.
            doc.viewPreferences.rulerOrigin = RulerOrigin.SPREAD_ORIGIN;
            doc.documentPreferences.documentBleedUniformSize = true;
            doc.documentPreferences.documentBleedTopOffset = LAYOUT.page.bleed;
            setMargins(doc.marginPreferences);
            var p;
            for (p = 0; p < LAYOUT.totalPages; p++) {
                setMargins(doc.pages.item(p).marginPreferences);
            }

            doc.layers.item(0).name = "Notes";
            var buildingsLayer = doc.layers.add({ name: "Buildings" });
            buildingsLayer.move(LocationOptions.AT_BEGINNING);
            var runnersLayer = doc.layers.add({ name: "Runners" });
            runnersLayer.move(LocationOptions.AT_BEGINNING);
            var none = doc.swatches.itemByName("None");

            // ScriptUI is optional (some script runners do not provide it).
            try {
                progress = new Window("palette", "Build marathon book");
                status = progress.add("statictext", undefined, "Preparing pages...");
                status.characters = 40;
                progressBar = progress.add("progressbar", undefined, 0, LAYOUT.totalPages);
                progressBar.preferredSize = [320, 16];
                progress.show();
            } catch (uiError) {
                // Keep a partially created window so finally can close it.
                progressBar = null;
                status = null;
            }

            for (p = 0; p < LAYOUT.pages.length; p++) {
                var plannedPage = LAYOUT.pages[p];
                try {
                    if (progressBar && status) {
                        status.text = "Placing page " + plannedPage.number + " of " + LAYOUT.totalPages + "…";
                        progressBar.value = plannedPage.number;
                        progress.update();
                    }
                } catch (updateError) {
                    progressBar = null;
                    status = null;
                }
                if (plannedPage.number < LAYOUT.firstPage) {
                    continue;
                }
                var page = doc.pages.item(plannedPage.number - 1);
                var pb = page.bounds;
                var i;
                for (i = 0; i < plannedPage.items.length; i++) {
                    var item = plannedPage.items[i];
                    var runner = item.kind === "runner";
                    var top = pb[0] + item.y;
                    var left = pb[1] + item.x;
                    var rect = page.rectangles.add({
                        geometricBounds: [top, left, top + item.h, left + item.w],
                        itemLayer: runner ? runnersLayer : buildingsLayer,
                        strokeWeight: 0,
                        fillColor: none,
                        strokeColor: none
                    });
                    try {
                        rect.name = item.file;
                    } catch (nameError) {
                        // Older InDesign versions may only support labels.
                    }
                    rect.label = item.file;
                    try {
                        var folder = runner ? runnersFolder : buildingsFolder;
                        var f = File(folder.fsName + "/" + item.file);
                        if (!f.exists) {
                            markMissing(rect, item.file);
                            continue;
                        }
                        // place() keeps the PNG linked. Explicit image bounds
                        // fit the visible trim box independently of PNG ppi.
                        var graphic = rect.place(f)[0];
                        var src = item.src;
                        var s = item.w / src.trim.w;
                        var imageTop = top - src.trim.y * s;
                        var imageLeft = left - src.trim.x * s;
                        graphic.geometricBounds = [imageTop, imageLeft, imageTop + src.h * s, imageLeft + src.w * s];
                        if (runner) {
                            runnersPlaced++;
                        } else {
                            buildingsPlaced++;
                        }
                    } catch (placementError) {
                        markMissing(rect, item.file);
                    }
                }
            }
        } finally {
            app.scriptPreferences.enableRedraw = previousRedraw;
            try {
                if (progress) {
                    progress.close();
                }
            } catch (closeError) {
                // UI cleanup must not prevent restoration of redraw.
            }
        }

        var summary = "Pages built: " + LAYOUT.totalPages + "\\nRunners placed: " + runnersPlaced + "\\nBuildings placed: " + buildingsPlaced;
        if (missing.length > 0) {
            summary += "\\n\\nMissing or failed files (" + missing.length + "):";
            var m;
            for (m = 0; m < missing.length && m < 20; m++) {
                summary += "\\n" + missing[m];
            }
            if (missing.length > 20) {
                summary += "\\n… and " + (missing.length - 20) + " more";
            }
            summary += "\\n\\nRed empty frames are labeled with their filenames for manual placement.";
        }
        alert(summary);
    }

    app.doScript(build, ScriptLanguage.JAVASCRIPT, undefined, UndoModes.ENTIRE_SCRIPT, "Build marathon book");
}());
`);
}

function toAscii(text: string): string {
  return text.replace(/[^\x00-\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}
