/* eslint no-unused-vars: ["error", { "argsIgnorePattern": "^_" }] */
"use strict";

import { PercentVisibleCalculatorPerPixel } from "./PerPixelCalculator.js";
import { Point3d } from "../../geometry/3d/Point3d.js";

/**
 * For calculators that render a perspective view of the target.
 * When the viewpoint is very close to the target, that view needs a field of view approaching 180º, and
 * anything closer than the near plane is clipped: the target shrinks to a sliver or disappears.
 * In that case, test rays from the viewpoint to points on the target instead.
 */
export const CloseRangeFallbackMixin = superclass => class extends superclass {

  /** Widest field of view for which the perspective view is used. */
  static MAX_FOV = Math.PI * (2 / 3); // 120º

  /** @type {PercentVisibleCalculatorPerPixel} */
  #rayCalculator;

  /**
   * Is the viewpoint too close to the target to render it?
   * Presumes setView has been called, so the camera is pointed at the target.
   * @returns {boolean}
   */
  viewpointTooClose() {
    const { zNear } = this.camera.perspectiveParameters;
    const maxTan = Math.tan(this.constructor.MAX_FOV * 0.5);
    const lookAtM = this.camera.lookAtMatrix;
    using tmp = Point3d.tmp;
    for ( const pt of this.targetShape.aabb.iterateVertices(tmp) ) {
      lookAtM.multiplyPoint3d(pt, pt);
      const depth = -pt.z; // Distance from the camera along the viewing axis.
      if ( depth <= zNear || Math.max(Math.abs(pt.x), Math.abs(pt.y)) > depth * maxTan ) return true;
    }
    return false;
  }

  /**
   * Percent visibility using rays, returned as this calculator's own result type.
   * Presumes setView has been called, so the obstacles are current.
   * @returns {PercentVisibleResult}
   */
  _rayCalculate() {
    const calc = this.#rayCalculator ??= new PercentVisibleCalculatorPerPixel();
    calc.config = this.config;
    calc.occlusionTester = this.occlusionTester;
    calc.targetShape = this.targetShape; // Also resets targetLocation, so set that after.
    calc.targetLocation.copyFrom(this.targetLocation);
    calc.viewpoint = this.viewpoint;

    const result = this._createResult();
    result.percentVisible = calc._calculate().percentVisible;
    return result;
  }
};
