//------------------------------------------------------------------------------
// Constructor scope
//------------------------------------------------------------------------------

/**
 * Creates a new Door object in an empty wall-layer cell.
 *
 * @constructor
 * @extends rune.display.Graphic
 *
 * @param {number} column Cell column.
 * @param {number} row Cell row.
 * @param {string} resource Door image resource name.
 * @param {string} [orientation="vertical"] Direction of the door surface.
 *
 * @throws {RangeError} If cell coordinates or orientation are invalid.
 *
 * @class
 * @classdesc
 *
 * A fixed surface sliding toward the positive end of its cell. The normal
 * display update lifecycle advances opening and closing. The remaining panel
 * is a finite segment on the doorway plane; rays, sight lines, movement and
 * occupancy intersect that segment, so they follow the opening fraction
 * continuously. The open gap is the part of the cell the panel has already
 * left. Grid pathfinding treats the cell as passable once the gap admits the
 * navigating radius, using the same geometry as movement. Activation, locks
 * and occupancy rules belong to game code.
 */
rune.raycast.Door = function(column, row, resource, orientation) {

    //--------------------------------------------------------------------------
    // Public properties
    //--------------------------------------------------------------------------

    /**
     * Surface orientation; VERTICAL lies along Y, HORIZONTAL along X.
     *
     * @type {string}
     */
    this.orientation = orientation || rune.raycast.Door.VERTICAL;
    if (this.orientation !== rune.raycast.Door.VERTICAL && this.orientation !== rune.raycast.Door.HORIZONTAL) {
        throw new RangeError("Invalid door orientation.");
    }
    if (column !== Math.floor(column) || row !== Math.floor(row) || !isFinite(column) || !isFinite(row)) {
        throw new RangeError("Door coordinates must be integer cells.");
    }

    /**
     * Opening or closing speed, in complete openings per second.
     *
     * @type {number}
     * @default 1
     */
    this.speed = 1;

    /**
     * Whether World.pick() can select the doorway, including when open.
     *
     * @type {boolean}
     */
    this.interactive = true;

    //--------------------------------------------------------------------------
    // Private properties
    //--------------------------------------------------------------------------

    /**
     * Current opening fraction, from zero (closed) to one (open).
     *
     * @type {number}
     * @private
     */
    this.m_openness = 0;

    /**
     * Target opening fraction.
     *
     * @type {number}
     * @private
     */
    this.m_target = 0;

    /**
     * Cached doorway plane geometry for the current opening fraction.
     * Rebuilt only when the opening, position or orientation changes, so any
     * number of queries within one frame all reuse a single derivation.
     *
     * @type {{start: number, length: number, ax: number, ay: number, bx: number, by: number}}
     * @private
     */
    this.m_geometry = {
        start: 0,
        length: 1,
        ax: 0,
        ay: 0,
        bx: 0,
        by: 0
    };

    /**
     * Opening fraction, cell and outline the cached geometry was derived from.
     *
     * @type {number}
     * @private
     */
    this.m_geometryOpenness = -1;
    this.m_geometryColumn = -1;
    this.m_geometryRow = -1;
    this.m_geometryVertical = null;

    //--------------------------------------------------------------------------
    // Super call
    //--------------------------------------------------------------------------

    /**
     * Extend rune.display.Graphic. The world-space cell is one tile square.
     */
    rune.display.Graphic.call(this, column, row, 1, 1, resource);
};

//------------------------------------------------------------------------------
// Inheritance
//------------------------------------------------------------------------------

rune.raycast.Door.prototype = Object.create(rune.display.Graphic.prototype);
rune.raycast.Door.prototype.constructor = rune.raycast.Door;

//------------------------------------------------------------------------------
// Public static constants
//------------------------------------------------------------------------------

/**
 * Door surface extending along the Y axis through the cell center.
 *
 * @type {string}
 * @const
 */
rune.raycast.Door.VERTICAL = "vertical";

/**
 * Door surface extending along the X axis through the cell center.
 *
 * @type {string}
 * @const
 */
rune.raycast.Door.HORIZONTAL = "horizontal";

//------------------------------------------------------------------------------
// Public getter and setter methods
//------------------------------------------------------------------------------

/**
 * Current opening fraction, from zero to one.
 *
 * @member {number} openness
 * @memberof rune.raycast.Door
 * @instance
 * @readonly
 */
Object.defineProperty(rune.raycast.Door.prototype, "openness", {
    /**
     * @this rune.raycast.Door
     * @ignore
     */
    get : function() {
        return this.m_openness;
    }
});

/**
 * Whether the door has finished opening. The cell is passable once the gap
 * admits the navigating radius, which happens before this becomes true.
 *
 * @member {boolean} isOpen
 * @memberof rune.raycast.Door
 * @instance
 * @readonly
 */
Object.defineProperty(rune.raycast.Door.prototype, "isOpen", {
    /**
     * @this rune.raycast.Door
     * @ignore
     */
    get : function() {
        return this.m_openness === 1;
    }
});

//------------------------------------------------------------------------------
// Public prototype methods (API)
//------------------------------------------------------------------------------

/**
 * Starts or resumes opening the door.
 *
 * @returns {undefined}
 */
rune.raycast.Door.prototype.open = function() {
    this.m_target = 1;
};

/**
 * Starts or resumes closing the door, subject to canClose().
 *
 * @returns {undefined}
 */
rune.raycast.Door.prototype.close = function() {
    this.m_target = 0;
};

/**
 * Reverses the target state, including during an opening or closing movement.
 *
 * @returns {undefined}
 */
rune.raycast.Door.prototype.toggle = function() {
    this.m_target = 1 - this.m_target;
};

/**
 * Allows closing by default. Override to check players, actors or game rules.
 * Returning false pauses closing without changing the target state.
 *
 * @returns {boolean}
 */
rune.raycast.Door.prototype.canClose = function() {
    return true;
};

/**
 * Width of the open gap in tiles, between zero (closed) and one (fully open).
 * The panel slides one cell, so the current opening fraction equals the gap.
 *
 * @returns {number}
 */
rune.raycast.Door.prototype.getClearance = function() {
    return this.m_openness;
};

/**
 * Whether the doorway gap admits a circle of the given radius. A circle needs
 * its diameter of clearance, so the cell becomes passable at an opening of
 * twice the radius. Movement, occupancy and pathfinding share this rule.
 *
 * @param {number} radius Non-negative collision radius in tiles.
 *
 * @returns {boolean}
 */
rune.raycast.Door.prototype.acceptsRadius = function(radius) {
    return this.m_openness >= 2 * Math.max(0, radius);
};

//------------------------------------------------------------------------------
// Override public prototype methods (ENGINE)
//------------------------------------------------------------------------------

/**
 * Advances the door toward its target using the normal world update hierarchy.
 *
 * @param {number} step Elapsed time in milliseconds.
 *
 * @throws {RangeError} If speed or elapsed time is not finite.
 * @returns {undefined}
 * @inheritDoc
 */
rune.raycast.Door.prototype.update = function(step) {
    if (!isFinite(this.speed) || !isFinite(step)) {
        throw new RangeError("Door updates require finite speed and elapsed time.");
    }
    rune.display.Graphic.prototype.update.call(this, step);
    if (this.m_target === this.m_openness || (this.m_target === 0 && !this.canClose())) {
        return;
    }
    var distance = Math.max(0, this.speed) * Math.max(0, step) / 1000;
    this.m_openness = this.m_target === 1 ?
        Math.min(1, this.m_openness + distance) : Math.max(0, this.m_openness - distance);
};

//------------------------------------------------------------------------------
// Package prototype methods (RENDERING)
//------------------------------------------------------------------------------

/**
 * Intersects the full doorway plane, including when its door is open.
 * Used for interaction and visual projection, independently of cell collision.
 *
 * @param {number} x Ray origin in tiles.
 * @param {number} y Ray origin in tiles.
 * @param {number} dx Ray direction x.
 * @param {number} dy Ray direction y.
 *
 * @returns {number} Ray parameter, or -1 when the doorway is missed.
 * @package
 * @ignore
 */
rune.raycast.Door.prototype.getRayDistance = function(x, y, dx, dy) {
    var vertical = this.orientation === rune.raycast.Door.VERTICAL;
    var direction = vertical ? dx : dy;
    if (direction === 0) {
        return -1;
    }
    var distance = vertical ? (this.x + 0.5 - x) / direction : (this.y + 0.5 - y) / direction;
    var position = vertical ? y + dy * distance - this.y : x + dx * distance - this.x;
    return distance >= 0 && position >= 0 && position < 1 ? distance : -1;
};

/**
 * Returns the moving door texture coordinate at a world position.
 * Coordinates outside zero to one lie beyond the visible door surface.
 *
 * @param {number} x World x in tiles.
 * @param {number} y World y in tiles.
 *
 * @returns {number}
 * @package
 * @ignore
 */
rune.raycast.Door.prototype.getTextureOffset = function(x, y) {
    return (this.orientation === rune.raycast.Door.VERTICAL ? y - this.y : x - this.x) - this.m_openness;
};

/**
 * Intersects a ray with the remaining panel segment only. The open gap is
 * ignored. A fully open door therefore never intersects the plane, and a ray
 * aimed at the gap passes through to whatever lies beyond. Gameplay rays,
 * sight lines and the view projection share this exact rule.
 *
 * @param {number} x Ray origin in tiles.
 * @param {number} y Ray origin in tiles.
 * @param {number} dx Ray direction x.
 * @param {number} dy Ray direction y.
 *
 * @returns {number} Ray parameter, or -1 when the gap, doorway or opening is missed.
 * @package
 * @ignore
 */
rune.raycast.Door.prototype.getPanelRayDistance = function(x, y, dx, dy) {
    if (this.m_openness >= 1) {
        return -1;
    }
    var distance = this.getRayDistance(x, y, dx, dy);
    if (distance < 0) {
        return -1;
    }
    var geometry = this.m_getGeometry();
    var along = this.orientation === rune.raycast.Door.VERTICAL ?
        y + dy * distance - this.y : x + dx * distance - this.x;
    return along >= geometry.start && along < geometry.start + geometry.length ? distance : -1;
};

//------------------------------------------------------------------------------
// Package prototype methods (COLLISION)
//------------------------------------------------------------------------------

/**
 * Tests a swept circle against the remaining panel segment, including its
 * endpoints. Starting in contact permits sliding along, or moving away from,
 * the panel. Mirrors rune.raycast.Surface.blocksMovement(), so doors and solid
 * surfaces resolve identically inside World movement.
 *
 * @param {number} x Start X in tiles.
 * @param {number} y Start Y in tiles.
 * @param {number} dx Displacement X in tiles.
 * @param {number} dy Displacement Y in tiles.
 * @param {number} radius Circle radius in tiles.
 *
 * @returns {boolean}
 * @package
 * @ignore
 */
rune.raycast.Door.prototype.blocksMovement = function(x, y, dx, dy, radius) {
    if (!isFinite(x) || !isFinite(y) || !isFinite(dx) || !isFinite(dy) ||
        !isFinite(radius) || radius < 0 || this.m_openness >= 1) {
        return false;
    }

    var geometry = this.m_getGeometry();
    var ax = geometry.ax;
    var ay = geometry.ay;
    var bx = geometry.bx;
    var by = geometry.by;
    var end = this.m_distanceToSegmentSquared(x + dx, y + dy, ax, ay, bx, by);
    if (dx === 0 && dy === 0) {
        return end <= radius * radius;
    }

    var start = this.m_distanceToSegmentSquared(x, y, ax, ay, bx, by);
    var nearest = Math.min(start, end,
        this.m_distanceToSegmentSquared(ax, ay, x, y, x + dx, y + dy),
        this.m_distanceToSegmentSquared(bx, by, x, y, x + dx, y + dy));
    if (start <= radius * radius && nearest >= start - 0.000000000001 && end >= start) {
        return false;
    }

    return nearest <= radius * radius;
};

//------------------------------------------------------------------------------
// Private prototype methods
//------------------------------------------------------------------------------

/**
 * Returns the remaining panel segment in world tiles, derived from the current
 * opening fraction. The cached object is rebuilt only when the opening, cell
 * position or orientation changes, so repeated same-frame queries share one
 * derivation and never recompute progress.
 *
 * @returns {{start: number, length: number, ax: number, ay: number, bx: number, by: number}}
 * @private
 */
rune.raycast.Door.prototype.m_getGeometry = function() {
    var geometry = this.m_geometry;
    var vertical = this.orientation === rune.raycast.Door.VERTICAL;
    if (this.m_geometryOpenness !== this.m_openness ||
        this.m_geometryColumn !== this.x || this.m_geometryRow !== this.y ||
        this.m_geometryVertical !== vertical) {
        var start = this.m_openness;
        var length = 1 - this.m_openness;
        var fixed = vertical ? this.x + 0.5 : this.y + 0.5;
        var axisStart = (vertical ? this.y : this.x) + start;
        var axisEnd = axisStart + length;
        geometry.start = start;
        geometry.length = length;
        if (vertical) {
            geometry.ax = fixed;
            geometry.ay = axisStart;
            geometry.bx = fixed;
            geometry.by = axisEnd;
        } else {
            geometry.ax = axisStart;
            geometry.ay = fixed;
            geometry.bx = axisEnd;
            geometry.by = fixed;
        }
        this.m_geometryOpenness = this.m_openness;
        this.m_geometryColumn = this.x;
        this.m_geometryRow = this.y;
        this.m_geometryVertical = vertical;
    }
    return geometry;
};

/**
 * Returns the squared distance from a point to a finite segment.
 *
 * @param {number} x Point X.
 * @param {number} y Point Y.
 * @param {number} ax Segment start X.
 * @param {number} ay Segment start Y.
 * @param {number} bx Segment end X.
 * @param {number} by Segment end Y.
 *
 * @returns {number}
 * @private
 */
rune.raycast.Door.prototype.m_distanceToSegmentSquared = function(x, y, ax, ay, bx, by) {
    var dx = bx - ax;
    var dy = by - ay;
    var length = dx * dx + dy * dy;
    var along = length === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / length));
    var pointX = x - (ax + along * dx);
    var pointY = y - (ay + along * dy);
    return pointX * pointX + pointY * pointY;
};
