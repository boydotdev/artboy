import { describe, expect, it } from 'vitest';
import { buildIndesignScript, indesignScriptFileName } from './indesign';
import type { BookLayoutFile, LayoutItem } from './layoutFile';

// Load the built-in module without requiring @types/node in this browser repo.
const vmModule = 'node:vm';
const { runInNewContext } = (await import(vmModule)) as {
  runInNewContext(code: string, context: object, options: { timeout: number }): unknown;
};

type Bounds = [number, number, number, number];
type Preferences = Record<string, string | number | boolean>;
type Swatch = { name: string; model?: string; space?: string; colorValue?: number[] };
type Layer = { name: string; move(location: string): void };
type Graphic = { geometricBounds: Bounds; remove(): void };
type Frame = {
  geometricBounds: Bounds;
  itemLayer: Layer;
  strokeWeight: number;
  strokeColor: Swatch;
  fillColor: Swatch;
  name?: string;
  label?: string;
  placedPath?: string;
  graphics: { readonly length: number; item(index: number): Graphic };
  place(file: { fsName: string }): Graphic[];
};
type FrameProperties = Pick<Frame, 'geometricBounds' | 'itemLayer' | 'strokeWeight' | 'strokeColor' | 'fillColor'>;

function fixture(): BookLayoutFile {
  const left: LayoutItem = {
    file: 'Left runner.png', kind: 'runner', x: 0.75, y: 1.2, w: 2.1, h: 2.7,
    src: { w: 400, h: 800, trim: { x: 23, y: 41, w: 140, h: 180 } },
  };
  const right: LayoutItem = {
    file: 'Right runner.png', kind: 'runner', x: 1.25, y: 0.5, w: 1.5, h: 2,
    src: { w: 600, h: 500, trim: { x: 30, y: 40, w: 150, h: 200 } },
  };
  const building: LayoutItem = {
    file: 'Spread building.png', kind: 'building', spread: true, x: 3, y: 0.25, w: 9, h: 4.5,
    src: { w: 1000, h: 600, trim: { x: 25, y: 50, w: 900, h: 450 } },
  };
  return {
    version: 1, generator: 'artboy-book', createdAt: '2026-10-06T00:00:00Z',
    page: { width: 8, height: 10, margin: 0.375, bleed: 0.125 },
    firstPage: 2, totalPages: 6,
    folders: { runners: 'Runner PNGs', buildings: 'Building PNGs' },
    pages: [
      // Even an accidental front-matter item must be ignored.
      { number: 1, side: 'right', kind: 'plain', items: [{ ...left, file: 'Front matter.png' }] },
      { number: 2, side: 'left', kind: 'spread-left', items: [left, building] },
      { number: 3, side: 'right', kind: 'spread-right', items: [right, { ...right, file: 'Missing runner.png' }] },
      { number: 6, side: 'left', kind: 'plain', items: [] },
    ],
  };
}

interface MockOptions {
  knownPaths?: Set<string>;
  confirm?: boolean;
  cancelFolder?: number;
  window?: 'working' | 'create-fails' | 'update-fails' | 'close-fails';
  placementFailures?: Set<string>;
  boundsFailures?: Set<string>;
  failFrameCreation?: boolean;
  unsupportedName?: boolean;
  initialRedraw?: boolean;
}

function mockIndesign(layout: BookLayoutFile, options: MockOptions = {}) {
  const knownPaths = options.knownPaths ?? new Set([
    '/runners/Left runner.png', '/runners/Right runner.png', '/buildings/Spread building.png',
  ]);
  const events: string[] = [];
  const alerts: string[] = [];
  const confirmations: string[] = [];
  const folderPrompts: string[] = [];
  const frames: Frame[] = [];
  const layerOrder: Layer[] = [];
  const colors: Swatch[] = [];
  const none: Swatch = { name: 'None' };
  const progress = { shown: false, closed: false, statuses: [] as string[], values: [] as number[] };
  const addLayer = (name: string): Layer => {
    const layer: Layer = {
      name,
      move(location) {
        expect(location).toBe('beginning');
        layerOrder.splice(layerOrder.indexOf(layer), 1);
        layerOrder.unshift(layer);
      },
    };
    layerOrder.push(layer);
    return layer;
  };
  addLayer('Layer 1');

  const pages = Array.from({ length: layout.totalPages }, (_, index) => {
    const number = index + 1;
    const left = number > 1 && number % 2 === 1 ? layout.page.width : 0;
    const pageFrames: Frame[] = [];
    return {
      bounds: [0, left, layout.page.height, left + layout.page.width] as Bounds,
      marginPreferences: {} as Preferences,
      frames: pageFrames,
      rectangles: {
        add(properties: FrameProperties): Frame {
          expect(app.scriptPreferences.enableRedraw).toBe(false);
          if (options.failFrameCreation) throw new Error('Unexpected document failure');
          const graphics: Graphic[] = [];
          const frame: Frame = {
            ...properties,
            graphics: {
              get length() { return graphics.length; },
              item(index) { return graphics[index]; },
            },
            place(file) {
              if (options.placementFailures?.has(file.fsName)) throw new Error('Cannot place PNG');
              frame.placedPath = file.fsName;
              let bounds: Bounds = [0, 0, 1, 1];
              const graphic: Graphic = {
                get geometricBounds() { return bounds; },
                set geometricBounds(value) {
                  if (options.boundsFailures?.has(file.fsName)) throw new Error('Cannot scale image');
                  bounds = value;
                },
                remove() { graphics.splice(graphics.indexOf(graphic), 1); },
              };
              graphics.push(graphic);
              return [graphic];
            },
          };
          if (options.unsupportedName) {
            Object.defineProperty(frame, 'name', { set() { throw new Error('No name property'); } });
          }
          frames.push(frame);
          pageFrames.push(frame);
          return frame;
        },
      },
    };
  });
  const doc = {
    documentPreferences: { allowPageShuffle: true } as Preferences,
    viewPreferences: {} as Preferences,
    marginPreferences: {} as Preferences,
    pages: { item: (index: number) => pages[index], get length() { return pages.length; } },
    layers: { item: (index: number) => layerOrder[index], add: ({ name }: { name: string }) => addLayer(name) },
    swatches: { itemByName(name: string) { expect(name).toBe('None'); return none; } },
    colors: { add(color: Swatch) { colors.push(color); return color; } },
  };
  const documents: typeof doc[] = [];
  const undoCalls: unknown[][] = [];
  const app = {
    scriptPreferences: { enableRedraw: options.initialRedraw ?? true },
    documents: {
      add({ documentPreferences }: { documentPreferences: Preferences }) {
        events.push('document');
        Object.assign(doc.documentPreferences, documentPreferences);
        documents.push(doc);
        return doc;
      },
    },
    doScript(fn: () => void, ...args: unknown[]) {
      events.push('doScript');
      undoCalls.push(args);
      fn();
    },
  };
  const context: Record<string, unknown> = {
    app,
    File: (path: string) => ({ fsName: path, exists: knownPaths.has(path) }),
    Folder: {
      selectDialog(prompt: string) {
        events.push('folder');
        folderPrompts.push(prompt);
        if (folderPrompts.length === options.cancelFolder) return null;
        return { fsName: folderPrompts.length === 1 ? '/runners' : '/buildings' };
      },
    },
    confirm(message: string) { events.push('confirm'); confirmations.push(message); return options.confirm ?? true; },
    alert(message: string) { events.push('alert'); alerts.push(message); },
    MeasurementUnits: { INCHES: 'inches' }, RulerOrigin: { SPREAD_ORIGIN: 'spread' },
    LocationOptions: { AT_BEGINNING: 'beginning' }, ScriptLanguage: { JAVASCRIPT: 'javascript' },
    UndoModes: { ENTIRE_SCRIPT: 'entire' }, ColorModel: { PROCESS: 'process' }, ColorSpace: { RGB: 'rgb' },
  };
  if (options.window) {
    context.Window = function () {
      if (options.window === 'create-fails') throw new Error('No ScriptUI');
      const status = { text: '', characters: 0 };
      const bar = { value: 0, preferredSize: [] as number[] };
      return {
        add(type: string, _bounds: unknown, value: string | number, max?: number) {
          if (type === 'statictext') { status.text = String(value); return status; }
          expect(type).toBe('progressbar');
          expect(max).toBe(layout.totalPages);
          return bar;
        },
        show() { progress.shown = true; },
        update() {
          if (options.window === 'update-fails') throw new Error('UI update unavailable');
          progress.statuses.push(status.text);
          progress.values.push(bar.value);
        },
        close() {
          progress.closed = true;
          if (options.window === 'close-fails') throw new Error('UI already closed');
        },
      };
    };
  }
  return {
    app, doc, documents, pages, frames, layerOrder, colors, none,
    events, alerts, confirmations, folderPrompts, undoCalls, progress,
    run() { runInNewContext(buildIndesignScript(layout).replace(/^#target indesign\r?\n/, ''), context, { timeout: 1000 }); },
  };
}

function expectBounds(actual: Bounds, expected: Bounds) {
  actual.forEach((value, index) => expect(Math.abs(value - expected[index])).toBeLessThan(1e-9));
}

describe('buildIndesignScript', () => {
  it('creates facing pages in inches, applies bleed and all margins, and preserves front matter', () => {
    const mock = mockIndesign(fixture());
    mock.run();
    expect(mock.documents).toHaveLength(1);
    expect(mock.doc.pages.length).toBe(6);
    expect(mock.doc.documentPreferences).toMatchObject({
      pageWidth: '8in', pageHeight: '10in', pagesPerDocument: 6, facingPages: true,
      startPageNumber: 1, allowPageShuffle: true, documentBleedUniformSize: true, documentBleedTopOffset: 0.125,
    });
    expect(mock.doc.viewPreferences).toEqual({ horizontalMeasurementUnits: 'inches', verticalMeasurementUnits: 'inches', rulerOrigin: 'spread' });
    const margins = { top: 0.375, bottom: 0.375, left: 0.375, right: 0.375 };
    expect(mock.doc.marginPreferences).toEqual(margins);
    for (const page of mock.pages) expect(page.marginPreferences).toEqual(margins);
    expect(mock.pages[0].frames).toHaveLength(0);
    expect(mock.frames).toHaveLength(4);
    expect(mock.undoCalls).toEqual([['javascript', undefined, 'entire', 'Build marathon book']]);
    expect(mock.events).toEqual(['confirm', 'folder', 'folder', 'doScript', 'document', 'alert']);
    expect(mock.confirmations[0]).toContain('6 pages');
    expect(mock.folderPrompts).toEqual(['Choose the RUNNERS folder (Runner PNGs)', 'Choose the BUILDINGS folder (Building PNGs)']);
    expect(mock.app.scriptPreferences.enableRedraw).toBe(true);
  });

  it('positions both runner sides and a gutter-crossing building with exact trim compensation', () => {
    const mock = mockIndesign(fixture());
    mock.run();
    const [left, building, right] = mock.frames;
    expectBounds(left.geometricBounds, [1.2, 0.75, 3.9, 2.85]);
    expectBounds(right.geometricBounds, [0.5, 9.25, 2.5, 10.75]);
    expectBounds(building.geometricBounds, [0.25, 3, 4.75, 12]);
    expect(building.geometricBounds[3]).toBeGreaterThan(fixture().page.width);
    expectBounds(left.graphics.item(0).geometricBounds, [0.585, 0.405, 12.585, 6.405]);
    expectBounds(right.graphics.item(0).geometricBounds, [0.1, 8.95, 5.1, 14.95]);
    expectBounds(building.graphics.item(0).geometricBounds, [-0.25, 2.75, 5.75, 12.75]);
    expect(left.placedPath).toBe('/runners/Left runner.png');
    expect(building.placedPath).toBe('/buildings/Spread building.png');
    expect(mock.layerOrder.map(layer => layer.name)).toEqual(['Runners', 'Buildings', 'Notes']);
    expect(left.itemLayer).toBe(mock.layerOrder[0]);
    expect(right.itemLayer).toBe(mock.layerOrder[0]);
    expect(building.itemLayer).toBe(mock.layerOrder[1]);
    expect(left.fillColor).toBe(mock.none);
    expect(left.strokeColor).toBe(mock.none);
    expect(left.strokeWeight).toBe(0);
    expect(left.name).toBe('Left runner.png');
    expect(left.label).toBe('Left runner.png');
  });

  it('leaves missing files as named red empty frames and excludes them from counts', () => {
    const mock = mockIndesign(fixture());
    mock.run();
    const missing = mock.frames[3];
    expect(missing.graphics.length).toBe(0);
    expect(missing.name).toBe('Missing runner.png');
    expect(missing.label).toBe('Missing runner.png');
    expect(missing.strokeWeight).toBe(1);
    expect(missing.strokeColor).toBe(mock.colors[0]);
    expect(mock.colors).toEqual([{ name: 'Missing', model: 'process', space: 'rgb', colorValue: [255, 0, 0] }]);
    expect(mock.alerts).toHaveLength(1);
    expect(mock.alerts[0]).toContain('Pages built: 6\nRunners placed: 2\nBuildings placed: 1');
    expect(mock.alerts[0]).toContain('Missing runner.png');
  });

  it('continues after placement and scaling failures, removing partially placed graphics', () => {
    const mock = mockIndesign(fixture(), {
      placementFailures: new Set(['/buildings/Spread building.png']),
      boundsFailures: new Set(['/runners/Left runner.png']),
      unsupportedName: true,
    });
    mock.run();
    expect(mock.frames.map(frame => frame.graphics.length)).toEqual([0, 0, 1, 0]);
    expect(mock.frames[0].label).toBe('Left runner.png');
    expect(mock.frames[0].strokeWeight).toBe(1);
    expect(mock.colors).toHaveLength(1);
    expect(mock.alerts[0]).toContain('Runners placed: 1\nBuildings placed: 0');
    expect(mock.alerts[0]).toContain('Left runner.png');
    expect(mock.alerts[0]).toContain('Spread building.png');
  });

  it.each([0, 1, 2])('exits quietly when cancelling confirmation or folder dialog %i', cancel => {
    const mock = mockIndesign(fixture(), cancel === 0 ? { confirm: false } : { cancelFolder: cancel });
    mock.run();
    expect(mock.documents).toHaveLength(0);
    expect(mock.undoCalls).toHaveLength(0);
    expect(mock.alerts).toHaveLength(0);
    expect(mock.folderPrompts).toHaveLength(cancel);
  });

  it('shows per-page progress and closes the palette', () => {
    const mock = mockIndesign(fixture(), { window: 'working' });
    mock.run();
    expect(mock.progress.shown).toBe(true);
    expect(mock.progress.closed).toBe(true);
    expect(mock.progress.statuses).toEqual([1, 2, 3, 6].map(page => `Placing page ${page} of 6…`));
    expect(mock.progress.values).toEqual([1, 2, 3, 6]);
  });

  it.each(['create-fails', 'update-fails', 'close-fails'] as const)('still builds when ScriptUI %s', window => {
    const mock = mockIndesign(fixture(), { window, initialRedraw: false });
    mock.run();
    expect(mock.alerts[0]).toContain('Runners placed: 2\nBuildings placed: 1');
    expect(mock.app.scriptPreferences.enableRedraw).toBe(false);
    if (window !== 'create-fails') expect(mock.progress.closed).toBe(true);
  });

  it('restores redraw and closes progress even if the build throws unexpectedly', () => {
    const mock = mockIndesign(fixture(), { failFrameCreation: true, window: 'working' });
    expect(() => mock.run()).toThrow('Unexpected document failure');
    expect(mock.app.scriptPreferences.enableRedraw).toBe(true);
    expect(mock.progress.closed).toBe(true);
  });

  it('lists at most 20 missing filenames and reports the remaining number', () => {
    const layout = fixture();
    const item = layout.pages[1].items[0];
    layout.pages = [{ number: 2, side: 'left', kind: 'plain', items: Array.from({ length: 23 }, (_, i) => ({ ...item, file: `Absent ${i}.png` })) }];
    const mock = mockIndesign(layout, { knownPaths: new Set() });
    mock.run();
    expect(mock.alerts[0]).toContain('Missing or failed files (23)');
    expect(mock.alerts[0]).toContain('Absent 19.png');
    expect(mock.alerts[0]).not.toContain('Absent 20.png');
    expect(mock.alerts[0]).toContain('… and 3 more');
    expect(mock.colors).toHaveLength(1);
  });

  it('stays 7-bit ASCII so accented file names survive ExtendScript and still resolve', () => {
    const layout = fixture();
    layout.pages[1].items[0] = { ...layout.pages[1].items[0], file: 'Zoë Ñúñez.png' };
    expect(/[^\x00-\x7f]/.test(buildIndesignScript(layout))).toBe(false);
    const mock = mockIndesign(layout, {
      knownPaths: new Set(['/runners/Zoë Ñúñez.png', '/runners/Right runner.png', '/buildings/Spread building.png']),
    });
    mock.run();
    expect(mock.frames[0].placedPath).toBe('/runners/Zoë Ñúñez.png');
    expect(mock.frames[0].name).toBe('Zoë Ñúñez.png');
  });

  it('embeds escaped JSON that evaluates and keeps the script body ES3-compatible', () => {
    const layout = fixture();
    const file = 'Runner\u2028\u2029"\\ let const => ` .map(.forEach(.indexOf(.png';
    layout.pages[1].items[0].file = file;
    const script = buildIndesignScript(layout);
    expect(script.startsWith('#target indesign\n')).toBe(true);
    expect(script).toContain('\\u2028\\u2029');
    expect(script).not.toContain('\u2028');
    expect(script).not.toContain('\u2029');
    const body = script.replace(/var LAYOUT = .*;\n/, '');
    for (const forbidden of [/\blet\s/, /\bconst\s/, /=>/, /`/, /\.forEach\(/, /\.map\(/, /\.indexOf\(/, /JSON\.parse\s*\(/, /\.trim\s*\(/, /,\s*[}\]]/, /\.fit\s*\(/]) {
      expect(body).not.toMatch(forbidden);
    }
    const mock = mockIndesign(layout, { knownPaths: new Set([`/runners/${file}`]) });
    mock.run();
    expect(mock.frames[0].label).toBe(file);
    expect(mock.frames[0].graphics.length).toBe(1);
  });
});

it('uses an artist-friendly JSX filename', () => {
  expect(indesignScriptFileName()).toBe('Build Marathon Book.jsx');
});
