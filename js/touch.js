var touches = [];

// Helpers
function findTouchIndex(identifier){
    for(var i = 0; i < touches.length; i++){
        if(touches[i].identifier === identifier) return i;
    }
    return -1;
}

// A touch in move mode that holds a train and isn't already in a pinch
function findUnpairedHolder(exclude){
    for(var i = 0; i < touches.length; i++){
        var t = touches[i];
        if(t !== exclude && t.draggedObject && !t.gesture && t.interactionPoint) return t;
    }
    return null;
}

function resetGestureBaseline(g){
    var pa = g.a.interactionPoint, pb = g.b.interactionPoint;
    g.lastMid = { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
    g.lastDist = Math.hypot(pb.x - pa.x, pb.y - pa.y);
    g.lastAngle = Math.atan2(pb.y - pa.y, pb.x - pa.x);
}

function startMoveGesture(holder, partner){
    if(!holder.interactionPoint || !partner.interactionPoint) return;
    var g = { wave: holder.draggedObject, a: holder, b: partner };
    resetGestureBaseline(g);
    holder.gesture = g;
    partner.gesture = g;
}

// Two fingers: translate by the midpoint, then rotate/scale about it
function updateMoveGesture(g){
    if(!g.wave.parent) return;   // train was removed
    var pa = g.a.interactionPoint, pb = g.b.interactionPoint;
    if(!pa || !pb) return;

    var mid = { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
    var dist = Math.hypot(pb.x - pa.x, pb.y - pa.y);
    var angle = Math.atan2(pb.y - pa.y, pb.x - pa.x);

    g.wave.position.x += mid.x - g.lastMid.x;
    g.wave.position.y += mid.y - g.lastMid.y;

    var dAngle = angle - g.lastAngle;
    if(dAngle > Math.PI) dAngle -= 2 * Math.PI;
    if(dAngle < -Math.PI) dAngle += 2 * Math.PI;

    var factor = g.lastDist > 1 ? dist / g.lastDist : 1;
    transformTrainAbout(g.wave, mid, dAngle, factor);

    g.lastMid = mid;
    g.lastDist = dist;
    g.lastAngle = angle;
}

// When one finger lifts, the other keeps dragging without a jump
function endMoveGesture(lifted){
    var g = lifted.gesture;
    if(!g) return;

    var remaining = (g.a === lifted) ? g.b : g.a;
    lifted.gesture = null;
    remaining.gesture = null;

    remaining.draggedObject = g.wave.parent ? g.wave : null;
    if(remaining.interactionPoint){
        remaining.interactionOffset = remaining.interactionPoint.clone();
    }
    lifted.draggedObject = null;
}

// Effective highlight/grain spread for a train (global + local offset), as an integer
function getTrainSpread(parent){
    if(parent && parent.params){
        return Math.ceil(Math.max(1, Math.min(10, highlightRange + (parent.params.spreadOffset || 0))));
    }
    return Math.ceil(highlightRange);
}

// Resume the existing context. Only rebuild if it was closed, so we never
// create a new context outside a gesture (which iOS would keep suspended).
function ensureAudioRunning(){
    if(context.state === 'closed') rebuildAudioContext();
    if(context.state !== 'running') context.resume().catch(function(){});
}

function stopTouchVoices(touch){
    for(var key in touch.voices){
        if(touch.voices[key]) touch.voices[key].stopVoice();
    }
    touch.voices = {};
}

function clearTouchHighlights(touch){
    for(var k = 0; k < touch.previouslyIntersected.length; k++){
        var hit = touch.previouslyIntersected[k];
        if(!hit || !hit.parent) continue;

        var parent = hit.parent;
        // Clear exactly the range that was painted
        var spread = touch.paintedSpreadByUUID[parent.uuid] || getTrainSpread(parent);

        for(var s = -spread; s <= spread; s++){
            var id = Math.max(Math.min(hit.index - s, parent.children.length - 1), 0);
            var block = parent.children[id];
            if(block){
                block.material.color.setHex(0x00ccff);
                block.scale.z = 1;
            }
        }
    }
    touch.previouslyIntersected = [];
}

// Fully remove a train: stop all voices, clear references, release audio nodes.
// Not touch-specific, so mouse.js can use it too.
function removeTrain(wave){
    // Touch voices and references
    for(var i = 0; i < touches.length; i++){
        var t = touches[i];
        for(var key in t.voices){
            if(key.indexOf(wave.uuid) === 0){
                t.voices[key].stopVoice();
                delete t.voices[key];
            }
        }
        t.previouslyIntersected = t.previouslyIntersected.filter(function(b){
            return b.parent !== wave;
        });
        if(t.draggedObject === wave) t.draggedObject = null;
    }

    // Mouse voices
    if(wave.voice && typeof wave.voice === 'object'){
        for(var k in wave.voice){
            if(wave.voice[k] && wave.voice[k].stopVoice) wave.voice[k].stopVoice();
        }
    }
    wave.voice = null;

    var idx = previouslyIntersectedParents.indexOf(wave);
    if(idx !== -1) previouslyIntersectedParents.splice(idx, 1);

    // Stale local-mode references
    if(sliderOwner === wave) sliderOwner = null;
    if(lastInteractedWave === wave) lastInteractedWave = null;

    // Release the per-train audio chain
    try { if(wave.trainDry) wave.trainDry.disconnect(); } catch(e) {}
    try { if(wave.trainWet) wave.trainWet.disconnect(); } catch(e) {}
    try { if(wave.bus) wave.bus.disconnect(); } catch(e) {}

    scene.remove(wave);
}

// Touch Handlers
function onTouchStart(event){
    event.preventDefault();
    ensureAudioRunning();

    isTouchInterface = true;

    // New gesture: the first train touched claims the sliders in local mode
    if(touches.length === 0) sliderOwner = null;

    for(var i = 0; i < event.changedTouches.length; i++){
        var ct = event.changedTouches[i];

        var scaledPointer = getScaledPointer(ct);
        var raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(scaledPointer, camera);

        var trackedTouch = {
            identifier: ct.identifier,
            raycaster: raycaster,
            previouslyIntersected: [],
            paintedSpreadByUUID: {},
            voices: {},
            interactionPoint: null,
            interactionOffset: null,
            draggedObject: null,
            gesture: null
        };

        touches.push(trackedTouch);

        if(addMode && waveformPath.points.length === 0){
            var startPoint = getInteractionPoint(scaledPointer);
            if(startPoint) waveformPath.beginAt(startPoint);
        }

        if(moveMode || duplicateMode){
            var floorHits = raycaster.intersectObject(floor);
            if(floorHits.length){
                trackedTouch.interactionPoint = floorHits[0].point.clone();
                trackedTouch.interactionOffset = floorHits[0].point.clone();
            }

            var hitWave = null;
            var hits = raycaster.intersectObjects(scene.children, true);
            for(var h = 0; h < hits.length; h++){
                var wave = hits[h].object.parent;
                if(wave && wave.buffer){ hitWave = wave; break; }
            }

            // Move mode: a second finger on empty space or the same train
            // pairs with the finger holding a train to pinch and rotate it
            var holder = moveMode ? findUnpairedHolder(trackedTouch) : null;

            if(holder && (!hitWave || hitWave === holder.draggedObject)){
                startMoveGesture(holder, trackedTouch);
            } else if(hitWave){
                trackedTouch.draggedObject = duplicateMode ? duplicateWaveform(hitWave) : hitWave;
            }
        }

        touchWave(trackedTouch);
    }
}

function onTouchMove(event){
    event.preventDefault();
    if(context.state !== 'running') context.resume().catch(function(){});

    for(var i = 0; i < event.changedTouches.length; i++){
        var ct = event.changedTouches[i];
        var index = findTouchIndex(ct.identifier);
        if(index === -1) continue;

        var touch = touches[index];
        touch.raycaster.setFromCamera(getScaledPointer(ct), camera);

        var floorHits = touch.raycaster.intersectObject(floor);
        if(floorHits.length){
            touch.interactionPoint = floorHits[0].point.clone();
        }

        touchWave(touch);
    }

    // Draw with the first moving finger only, once per event
    if(addMode && event.changedTouches.length && waveformPath.points.length > 0){
        var point = getInteractionPoint(getScaledPointer(event.changedTouches[0]));
        if(point) waveformPath.addPoint(point);
    }
}

function onTouchEnd(event){
    event.preventDefault();
    ensureAudioRunning();

    for(var i = 0; i < event.changedTouches.length; i++){
        var index = findTouchIndex(event.changedTouches[i].identifier);
        if(index === -1) continue;

        var touch = touches[index];

        endMoveGesture(touch);
        stopTouchVoices(touch);
        clearTouchHighlights(touch);
        touch.paintedSpreadByUUID = {};

        if(duplicateMode && touch.draggedObject){
            touch.draggedObject = null;
            toggleDuplicateMode();
        }

        touches.splice(index, 1);
    }

    // Finish drawing once all fingers are lifted
    if(addMode && touches.length === 0){
        if(data && waveformPath.points.length >= 2){
            var obj = waveformPath.createObject();
            waveformPaths.push(obj.spline);
            drawWave(obj.spline);
            toggleAddMode();
        } else {
            waveformPath.clear();
        }
    }
}

// Interaction
function touchWave(touch){

    if(moveMode || duplicateMode){
        if(touch.gesture){
            updateMoveGesture(touch.gesture);
            return;
        }
        if(!touch.draggedObject || !touch.interactionPoint || !touch.interactionOffset) return;

        var dx = touch.interactionPoint.x - touch.interactionOffset.x;
        var dy = touch.interactionPoint.y - touch.interactionOffset.y;
        touch.interactionOffset.x = touch.interactionPoint.x;
        touch.interactionOffset.y = touch.interactionPoint.y;
        touch.draggedObject.position.x += dx;
        touch.draggedObject.position.y += dy;
        return;
    }

    if(addMode) return;

    var intersects = touch.raycaster.intersectObjects(scene.children, true);

    clearTouchHighlights(touch);

    // Group hits by train
    var parentHits = {};

    for(var l = 0; l < intersects.length; l++){
        var intersected = intersects[l].object;
        var parent = intersected.parent;
        if(!parent || !parent.buffer) continue;

        if(deleteMode){
            removeTrain(parent);
            toggleDeleteMode();
            return;
        }

        lastInteractedWave = parent;
        if(localMode && sliderOwner === null && parent.params){
            sliderOwner = parent;
            loadParamsToSliders(sliderOwner.params);
        }

        if(!parentHits[parent.uuid]){
            parentHits[parent.uuid] = { parent: parent, hits: [] };
        }
        parentHits[parent.uuid].hits.push(intersected);

        // Paint highlight using this train's effective spread
        var spread = getTrainSpread(parent);
        touch.paintedSpreadByUUID[parent.uuid] = spread;

        for(var s = -spread; s <= spread; s++){
            var gradient = (spread - Math.abs(s)) / 7;
            var id = Math.max(Math.min(intersected.index - s, parent.children.length - 1), 0);
            var block = parent.children[id];
            if(block){
                block.material.color.setRGB(gradient * 2, gradient * 0.8, 0.655);
                block.scale.z = 1.2 + gradient;
            }
        }

        touch.previouslyIntersected.push(intersected);
    }

    // One voice per crossing region on each train
    var currentVoiceKeys = [];

    for(var uuid in parentHits){
        var hits = parentHits[uuid].hits;
        var regionSpread = getTrainSpread(parentHits[uuid].parent);

        hits.sort(function(a, b){ return a.index - b.index; });

        var regions = [];
        var currentRegion = [hits[0]];

        for(var h = 1; h < hits.length; h++){
            if(hits[h].index - currentRegion[currentRegion.length - 1].index <= regionSpread * 2){
                currentRegion.push(hits[h]);
            } else {
                regions.push(currentRegion);
                currentRegion = [hits[h]];
            }
        }
        regions.push(currentRegion);

        for(var r = 0; r < regions.length; r++){
            var regionCenter = regions[r][Math.floor(regions[r].length / 2)];
            // Key by position on the train so small movements don't restart the voice
            var stableIndex = Math.round(regionCenter.index / regionSpread) * regionSpread;
            var voiceKey = uuid + '_' + stableIndex;
            currentVoiceKeys.push(voiceKey);

            if(!touch.voices[voiceKey]){
                touch.voices[voiceKey] = new voice();
                touch.voices[voiceKey].playVoice(regionCenter);
            } else {
                touch.voices[voiceKey].intersectedBlock = regionCenter;
            }
        }
    }

    // Stop voices for regions no longer touched
    for(var key in touch.voices){
        if(currentVoiceKeys.indexOf(key) === -1){
            touch.voices[key].stopVoice();
            delete touch.voices[key];
        }
    }
}