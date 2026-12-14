// mouse.js
// Uses globals from index.html: scene, camera, context, mousePressed, isTouchInterface,
// addMode, moveMode, duplicateMode, deleteMode, localMode, sliderOwner,
// lastInteractedWave, previouslyIntersectedParents, draggedObject, data
// Uses helpers from touch.js: getTrainSpread, ensureAudioRunning, removeTrain

var interactionOffset = null;

var mouseState = {
    voices: {},       // keyed by uuid + '_' + stableIndex, same scheme as touch
    highlighted: [],   // { block, spread } painted on the last move
    lastPointer: null   // last cursor position, used as the gesture pivot
};

// Helpers

// All train blocks under the pointer (ignores grid, floor, etc.)
function raycastTrainBlocks(scaledPointer){
    var raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(scaledPointer, camera);
    var hits = raycaster.intersectObjects(scene.children, true);

    var blocks = [];
    for(var i = 0; i < hits.length; i++){
        var obj = hits[i].object;
        if(obj.parent && obj.parent.buffer) blocks.push(obj);
    }
    return blocks;
}

function firstTrainAt(scaledPointer){
    var blocks = raycastTrainBlocks(scaledPointer);
    return blocks.length ? blocks[0].parent : null;
}

function clearMouseHighlights(){
    for(var i = 0; i < mouseState.highlighted.length; i++){
        var entry = mouseState.highlighted[i];
        var parent = entry.block.parent;
        if(!parent) continue;

        for(var s = -entry.spread; s <= entry.spread; s++){
            var id = Math.max(Math.min(entry.block.index - s, parent.children.length - 1), 0);
            var b = parent.children[id];
            if(b){
                b.material.color.setHex(0x00ccff);
                b.scale.z = 1;
            }
        }
    }
    mouseState.highlighted = [];
}

function stopMouseVoices(){
    for(var key in mouseState.voices){
        mouseState.voices[key].stopVoice();
    }
    mouseState.voices = {};
    previouslyIntersectedParents = [];
}

// Mouse Handlers
function onMouseDown(event){
    if(isTouchInterface) return;

    ensureAudioRunning(); // a click is a valid gesture to unlock audio

    document.getElementById('globalContainer').style.pointerEvents = 'none';
    mousePressed = true;

    var scaledPointer = getScaledPointer(event);
    mouseState.lastPointer = scaledPointer;

    if(addMode){
        var startPoint = getInteractionPoint(scaledPointer);
        if(startPoint) waveformPath.beginAt(startPoint);
        return;
    }

    var wave = firstTrainAt(scaledPointer);

    // Clicking (not hovering) selects the train for local control
    if(wave){
        lastInteractedWave = wave;
        if(localMode && wave.params){
            sliderOwner = wave;
            loadParamsToSliders(wave.params);
        }
    }

    if(deleteMode){
        if(wave){
            clearMouseHighlights();
            stopMouseVoices();
            removeTrain(wave);
            toggleDeleteMode();
        }
        return;
    }

    if((moveMode || duplicateMode) && wave){
        clearMouseHighlights();
        stopMouseVoices();
        draggedObject = duplicateMode ? duplicateWaveform(wave) : wave;
        var p = getInteractionPoint(scaledPointer);
        interactionOffset = p ? p.clone() : null;
    }
}

function onMouseUp(event){
    if(isTouchInterface) return;

    document.getElementById('globalContainer').style.pointerEvents = 'auto';
    mousePressed = false;

    if(addMode){
        if(data && waveformPath.points.length >= 2){
            var obj = waveformPath.createObject();
            waveformPaths.push(obj.spline);
            drawWave(obj.spline);
            toggleAddMode();
        } else {
            // A click without dragging, or no sound file decoded yet
            waveformPath.clear();
        }
        return;
    }

    if(duplicateMode && draggedObject){
        toggleDuplicateMode();
    }

    draggedObject = null;
    interactionOffset = null;
}

function onMouseMove(event){
    if(isTouchInterface) return;

    var scaledPointer = getScaledPointer(event);
    mouseState.lastPointer = scaledPointer;

    if(addMode){
        // Don't leave hover voices running while drawing
        clearMouseHighlights();
        stopMouseVoices();

        if(mousePressed && waveformPath.points.length > 0){
            var p = getInteractionPoint(scaledPointer);
            if(p) waveformPath.addPoint(p);
        }
        return;
    }

    if((moveMode || duplicateMode) && mousePressed){
        dragTo(scaledPointer);
        return;
    }

    interactWithWave(scaledPointer);
}

// Dragging

function dragTo(scaledPointer){
    if(!draggedObject || !interactionOffset) return;

    var p = getInteractionPoint(scaledPointer);
    if(!p) return;

    draggedObject.position.x += p.x - interactionOffset.x;
    draggedObject.position.y += p.y - interactionOffset.y;
    interactionOffset.copy(p);
}

// Hover Granulation
function interactWithWave(scaledPointer){

    var blocks = raycastTrainBlocks(scaledPointer);

    clearMouseHighlights();

    // Group hits by train
    var parentHits = {};
    var hovered = [];

    for(var i = 0; i < blocks.length; i++){
        var block = blocks[i];
        var parent = block.parent;

        if(!parentHits[parent.uuid]){
            parentHits[parent.uuid] = { parent: parent, hits: [] };
            hovered.push(parent);
        }
        parentHits[parent.uuid].hits.push(block);

        if(mousePressed) lastInteractedWave = parent;

        // Paint highlight using this train's effective spread
        var spread = getTrainSpread(parent);
        for(var s = -spread; s <= spread; s++){
            var gradient = (spread - Math.abs(s)) / 7;
            var id = Math.max(Math.min(block.index - s, parent.children.length - 1), 0);
            var b = parent.children[id];
            if(b){
                b.material.color.setRGB(gradient * 2, gradient * 0.8, 0.655);
                b.scale.z = 1.2 + gradient;
            }
        }
        mouseState.highlighted.push({ block: block, spread: spread });
    }

    // Trains currently under the cursor (used by getActiveTouchedParents)
    previouslyIntersectedParents = hovered;

    // One voice per crossing region on each train (same as touch)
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
            var stableIndex = Math.round(regionCenter.index / regionSpread) * regionSpread;
            var voiceKey = uuid + '_' + stableIndex;
            currentVoiceKeys.push(voiceKey);

            if(!mouseState.voices[voiceKey]){
                mouseState.voices[voiceKey] = new voice();
                mouseState.voices[voiceKey].playVoice(regionCenter);
            } else {
                mouseState.voices[voiceKey].intersectedBlock = regionCenter;
            }
        }
    }

    // Stop voices for regions no longer hovered
    for(var key in mouseState.voices){
        if(currentVoiceKeys.indexOf(key) === -1){
            mouseState.voices[key].stopVoice();
            delete mouseState.voices[key];
        }
    }
}

// ---------- Trackpad gestures (move mode) ----------

// Pinch and rotate apply only to the train being dragged (click held),
// pivoting around the cursor, the same as moving
function applyDesktopGesture(scaledPointer, dRotation, scaleFactor){
    if(!moveMode || isTouchInterface || !mousePressed) return;
    if(!draggedObject || !draggedObject.parent || !scaledPointer) return;

    var pivot = getInteractionPoint(scaledPointer);
    if(pivot) transformTrainAbout(draggedObject, pivot, dRotation, scaleFactor);
}

// Safari: native pinch and rotate gestures
var safariGesture = null;

function onGestureStart(e){
    e.preventDefault();   // stop page zoom
    if(isTouchInterface) return;   // iOS: touch handlers own gestures
    safariGesture = { scale: 1, rotation: 0 };
}

function onGestureChange(e){
    e.preventDefault();
    if(isTouchInterface || !safariGesture || safariGesture.scale <= 0) return;

    var factor = e.scale / safariGesture.scale;
    // Safari reports clockwise degrees; Three.js uses counterclockwise radians
    var dRot = -(e.rotation - safariGesture.rotation) * Math.PI / 180;

    safariGesture.scale = e.scale;
    safariGesture.rotation = e.rotation;

    applyDesktopGesture(mouseState.lastPointer, dRot, factor);
}

function onGestureEnd(e){
    e.preventDefault();
    safariGesture = null;
}

// Chrome/Firefox: trackpad pinch arrives as ctrl + wheel.
// Option/Alt + scroll rotates (these browsers don't expose rotation).
function onWheel(e){
    if(isTouchInterface) return;

    var pinch = e.ctrlKey;
    var rotate = e.altKey && !pinch;
    if(!pinch && !rotate) return;

    e.preventDefault();          // stop browser zoom on the canvas
    if(safariGesture) return;    // Safari is already handling this gesture

    var delta = e.deltaY || e.deltaX;
    if(e.deltaMode === 1) delta *= 16;   // lines to pixels

    var pointer = getScaledPointer(e);
    if(pinch) applyDesktopGesture(pointer, 0, Math.exp(-delta * 0.01));
    else      applyDesktopGesture(pointer, -delta * 0.004, 1);
}