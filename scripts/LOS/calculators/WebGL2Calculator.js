/* globals
CONFIG,
OffscreenCanvas,
*/
/* eslint no-unused-vars: ["error", { "argsIgnorePattern": "^_" }] */
"use strict";

// WebGL2 folder
import { WebGL2 } from "../WebGL2/WebGL2.js";
import { LOSRendererWebGL2 } from "../WebGL2/LOSRendererWebGL2.js";
import { RedPixelCounter } from "../WebGL2/RedPixelCounter.js";

// LOS folder
import { CloseRangeFallbackMixin } from "./CloseRangeFallback.js";
import { PercentVisibleCalculatorAbstract, PercentVisibleResult } from "./PercentVisibleCalculator.js";

// Base folder
import { MODULE_ID } from "../../const.js";

/* Opacity / Transparency
Handled in the shader.
Red: target
Green: terrain
Blue: obstacle
Alpha: transparency

Target pass writes alpha = 1 on target pixels. (0 when constrained wall shader flags the pixel.)
New last pass draws each partial obstacle with alpha blending to the alpha channel only: dst.a = dst.a x (1 - src.a),
where src.a is the obstacle's opacity. Overlapping layers multiply, so two 50% layers leave 25%.
The pass depth-tests agains tthe target and solid obstacles but does not write depth,
so a layer behind a solid wall, or behind the target, contributes nothing and layers don’t hide each other.

The pixel counter adds 1 − T to the blocked total for unblocked red pixels.
A flagged pixel (alpha 0) is T = 0, so it is still fully blocked.
*/


export class PercentVisibleWebGL2Result extends PercentVisibleResult {

  data = {
    blocked: null,
    target: null,
    blockedCount: null,
    targetCount: null,
    transmittance: null,    // Map<pixel, 0–1> (map counters only): target pixels seen through partial obstacles.
  };

  logData() {
    console.log(`Total Blocked: ${this.data.blockedCount}\tTotal Target: ${this.data.targetCount}`);
    console.table({
      blocked: this.data.blocked.cardinality,
      target: this.data.target.cardinality,
    });
  }

  clone() {
    const out = new this.constructor();
    out.config = structuredClone(this.config);
    out.visibility = this.visibility;
    const { blocked, target, blockedCount, targetCount, transmittance } = this.data;
    Object.assign(out.data, {
      blocked: blocked?.clone() ?? null,
      target: target?.clone() ?? null,
      blockedCount,
      targetCount,
      transmittance: transmittance ? new Map(transmittance) : null,
    });
    if ( this.percentVisibleOverriden ) out.percentVisible = this.percentVisible;
    return out;
  }

  get totalTargetArea() {
    return this.data.targetCount ?? (this.data.target.cardinality || 0);
  }

  get blockedArea() {
    const { blocked, blockedCount, transmittance } = this.data;
    if ( blockedCount != null ) return blockedCount; // Count type: already fractional.
    let area = blocked?.cardinality || 0;
    if ( transmittance ) {
      for ( const [i, t] of transmittance ) {
        if ( !blocked.has(i) ) area += 1 - t;
      }
    }
    return area;
  }

  // Handled by the calculator, which combines multiple results.
  // TODO: Fix.
  get largeTargetArea() { return this.totalTargetArea; }

  get visibleArea() { return this.targetArea - this.blockedArea; }

  /**
   * Blend this result with another result, taking the maximum values at each test location.
   * Used to treat viewpoints as "eyes" in which 2+ viewpoints are combined to view an object.
   * @param {PercentVisibleResult} other
   * @returns {PercentVisibleResult} A new combined set.
   */
  blendMaximize(other) {
    let out = super.blendMaximize(other);
    if ( out ) return out;

    // Per-pixel weights cannot be merged with the bitset logic below. Keep whichever view sees more.
    if ( this.data.transmittance?.size || other.data.transmittance?.size ) {
      return PercentVisibleResult.max(this, other).clone();
    }

    out = this.clone();
    if ( this.data.target ) out.data.target.union(other.data.target);
    if ( this.data.blocked ) out.data.blocked.intersection(other.data.blocked);
    if ( this.data.blockedCount != null ) {
      out.data.blockedCount = Math.min(this.data.blockedCount, other.data.blockedCount);
    }
    if ( this.data.targetCount != null ) {
      out.data.targetCount = Math.max(this.data.targetCount, other.data.targetCount);
    }
    return out;
  }
}

export class PercentVisibleCalculatorWebGL2 extends CloseRangeFallbackMixin(PercentVisibleCalculatorAbstract) {

  /** @type {class} */
  static resultClass = PercentVisibleWebGL2Result;

  /** @type {"calculated"|"full"} What token geometry to use for the target */
  static targetGeometryType = "full"; // GPU constrains the token itself.

  /** @type {WebGL2} */
  static webGL2;

  /** @type {LOSRendererWebGL2} */
  static defaultRenderer;

  /** @type {WebGL2Context} */
  get gl() { return this.constructor.webGL2.gl; }

  /** @type {LOSRendererWebGL2} */
  get renderer() { return this.constructor.defaultRenderer; }

  /** @type {RedPixelCounter} */
  get redPixelCounter() { return this.constructor.redPixelCounter; }

  constructor(opts) {
    super(opts);

    // Fix the camera values.
    this.camera.UP = this.camera.constructor.UP;
    this.camera.mirrorM = this.camera.constructor.MIRRORM_DIAG;

    this.constructor.createOffscreenCanvas();

    // Create the renderer and related objects, as needed.
    this.constructor.createDefaultRenderer(this.camera);
  }

  get isReady() {
    const r = this.renderer;
    return Boolean(r) && !r.webGL2.contextLost && r.ready;
  }

  // ----- NOTE: Default Renderer ----- //

  /** @type {OffscreenCanvas} */
  static glCanvas;

  /** @type {RedPixelCounter} */
  static redPixelCounter;

  static createOffscreenCanvas() {
    if ( !this.glCanvas ) {
      const size = CONFIG[MODULE_ID].renderTextureSize || 128;
      this.glCanvas = new OffscreenCanvas(size, size);
    }
  }

  /** @type {function[2]} */
  static _contextUnregisters = [];

  static createDefaultRenderer(camera) {
    if ( this.defaultRenderer ) return;
    if ( !this.glCanvas ) this.createOffscreenCanvas();
    const hook = `${MODULE_ID}.webGL2ContextChanged`;
    const gl = this.glCanvas.getContext("webgl2");
    if ( !gl ) {
      CONFIG[MODULE_ID].webGL2Unavailable = true;
      Hooks.callAll(hook, true)
      return;
    }

    const webGL2 = this.webGL2 = WebGL2.create(gl);
    this.defaultRenderer = new LOSRendererWebGL2({ webGL2, camera });
    this.redPixelCounter = new RedPixelCounter(webGL2);

    // After the renderer, so on restore the renderer has rebuilt before the hook fires.

    this._contextUnregisters = [
      webGL2.onContextLost(() => Hooks.callAll(hook, true)),
      webGL2.onContextRestored(() => Hooks.callAll(hook, false)),
    ];
  }

  // ----- NOTE: Initialize ----- //

  /** @type {Promise|null} */
  static _rendererReady = null;

  #initialized = false;

  async initialize() {
    if ( this.#initialized ) return;
    await super.initialize();
    const ctor = this.constructor;
    ctor._rendererReady ??= ctor.defaultRenderer?.initialize().catch(err => {
      ctor._rendererReady = null;   // Allow a retry after a failed shader load
      throw err;
    });
    await ctor._rendererReady;
    this.#initialized = true;
  }

  /**
   * Render the current view from the viewer.
   * Used both for calculation and debugging views.
   * @param {LOSRendererWebGL2}
   * @param {object} [opts]       Options passed to the renderer
   */
  _render(renderer, opts) {
    renderer ??= this.renderer;
    renderer.camera = this.camera;
    renderer.updateCameraBuffer();
    renderer.prerender(this.targetShape, this.occlusionTester, this.partiallyBlockingObstacles());
    renderer.render(opts);
  }


  _calculate() {
    const result = super._calculate(); // Test radius between viewpoint and target.
    if ( result.visibility === PercentVisibleResult.VISIBILITY.NONE ) return result; // Outside of radius.
    if ( this.viewpointTooClose() ) return this._rayCalculate();
    if ( !this.isReady ) return result.makeFullyNotVisible();
    result.visibility = PercentVisibleResult.VISIBILITY.MEASURED;

    // Render the target and obstacles.
    this.renderer.bindFramebuffer();
    this._render(this.renderer);

    // Calculate the resulting area of the target and target with obstacles.
    const pixelCounterType = CONFIG[MODULE_ID].pixelCounterType;
    const { width, height } = this.renderer.frame;
    const res = this.redPixelCounter[pixelCounterType]({ width, height });
    this.renderer.unbindFramebuffer();

    const lastResult = this._createResult();
    if ( pixelCounterType.startsWith("map") ) {
      lastResult.data.blocked = res.redBlocked;
      lastResult.data.target = res.red;
      lastResult.data.transmittance = res.transmittance ?? null;
    } else {
      lastResult.data.blockedCount = res.redBlocked;
      lastResult.data.targetCount = res.red;
    }
    return lastResult;
  }

  _drawCanvasDebug(result, debugDraw, otOpts = {}) {
    otOpts.tileSubtype ??= "boundarySubtype";
    otOpts.levelSubtype ??= "boundarySubtype";
    super._drawCanvasDebug(result, debugDraw, otOpts);
  }

  /**
   * Release scene-specific GPU data. Call on canvas teardown. Keeps the renderer for the session.
   */
  static clearSceneData() { this.defaultRenderer?.clearDrawables(); }

  /**
   * Release the offscreen context entirely. Call only when the user stops using WebGL2,
   * never for the context-loss fallback. The next WebGL2 calculator builds a fresh context.
   */
  static async destroy() {
    try { await this._rendererReady; } catch(_err) { /* Ignore */ }
    this._rendererReady = null;

    const webGL2 = this.webGL2;
    this._contextUnregisters.forEach(fn => fn());   // First, so the release is silent
    this._contextUnregisters.length = 0;
    this.defaultRenderer?.destroy();                // Deletes GL objects and its restore listener
    this.defaultRenderer = undefined;
    this.redPixelCounter = undefined;
    webGL2?.destroy();                              // Removes canvas listeners, loses the context
    this.webGL2 = undefined;
    this.glCanvas = undefined;                      // A lost context can't be reused, so drop the canvas
    CONFIG[MODULE_ID].webGL2Unavailable = false;    // If the user returns to WebGL2, try again
  }
}


