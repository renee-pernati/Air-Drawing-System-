/* ==========================================================================
   Air Drawing System — script.js
   Uses MediaPipe Hands to detect hand landmarks in real time and translate
   gestures into drawing actions on an HTML5 canvas.

   Gestures:
     - One finger up (index only)         -> DRAW
     - Open palm (all fingers extended)   -> ERASE (clears canvas)
     - Closed fist (no fingers extended)  -> PAUSE (no drawing)
     - Pinch (thumb tip near index tip)   -> MOVE (reposition cursor, no draw)
   ========================================================================== */

(() => {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* DOM References                                                       */
  /* ------------------------------------------------------------------ */
  const videoElement = document.getElementById('webcam');
  const overlayCanvas = document.getElementById('overlayCanvas');
  const drawCanvas = document.getElementById('drawCanvas');
  const overlayCtx = overlayCanvas.getContext('2d');
  const drawCtx = drawCanvas.getContext('2d');

  const statusBadge = document.getElementById('statusBadge');
  const statusText = document.getElementById('statusText');
  const loadingOverlay = document.getElementById('loadingOverlay');
  const loadingText = document.getElementById('loadingText');
  const errorOverlay = document.getElementById('errorOverlay');
  const errorText = document.getElementById('errorText');
  const retryBtn = document.getElementById('retryBtn');

  const colorPicker = document.getElementById('colorPicker');
  const presetColors = document.querySelectorAll('.preset-color');
  const brushSizeInput = document.getElementById('brushSize');
  const brushSizeValue = document.getElementById('brushSizeValue');

  const undoBtn = document.getElementById('undoBtn');
  const redoBtn = document.getElementById('redoBtn');
  const clearBtn = document.getElementById('clearBtn');
  const saveBtn = document.getElementById('saveBtn');

  const toggleCamera = document.getElementById('toggleCamera');
  const toggleSkeleton = document.getElementById('toggleSkeleton');
  const videoWrapper = document.querySelector('.video-wrapper');

  /* ------------------------------------------------------------------ */
  /* State                                                                */
  /* ------------------------------------------------------------------ */
  let brushColor = colorPicker.value;
  let brushSize = parseInt(brushSizeInput.value, 10);

  // Drawing path state
  let isDrawing = false;        // True while index-finger "draw" gesture is active
  let lastX = null;
  let lastY = null;

  // History stacks for undo/redo. Each entry is an ImageData snapshot.
  const undoStack = [];
  const redoStack = [];
  const MAX_HISTORY = 30;

  // Current gesture label, used to avoid redundant state changes
  let currentGesture = 'idle';

  // Camera / MediaPipe instances (kept so we can stop/restart on retry)
  let camera = null;
  let handsModel = null;

  /* ------------------------------------------------------------------ */
  /* Canvas Sizing                                                        */
  /* ------------------------------------------------------------------ */

  /**
   * Resize all canvases to match the displayed size of the video wrapper.
   * Preserves the current drawing by redrawing it onto the resized canvas.
   */
  function resizeCanvases() {
    const rect = videoWrapper.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));

    // Preserve current drawing as an image before resizing (resizing clears canvas)
    let snapshot = null;
    if (drawCanvas.width > 0 && drawCanvas.height > 0) {
      try {
        snapshot = drawCtx.getImageData(0, 0, drawCanvas.width, drawCanvas.height);
      } catch (e) {
        snapshot = null;
      }
    }

    [overlayCanvas, drawCanvas].forEach((canvas) => {
      canvas.width = width;
      canvas.height = height;
    });

    // Restore previous drawing (scaled to top-left, best effort)
    if (snapshot) {
      const tempCanvas = document.createElement('canvas');
      tempCanvas.width = snapshot.width;
      tempCanvas.height = snapshot.height;
      const tempCtx = tempCanvas.getContext('2d');
      tempCtx.putImageData(snapshot, 0, 0);
      drawCtx.drawImage(tempCanvas, 0, 0, snapshot.width, snapshot.height, 0, 0, width, height);
    }
  }

  // Re-size on window resize (debounced)
  let resizeTimeout = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimeout);
    resizeTimeout = setTimeout(resizeCanvases, 150);
  });

  /* ------------------------------------------------------------------ */
  /* History (Undo / Redo) Management                                    */
  /* ------------------------------------------------------------------ */

  /**
   * Save the current canvas state onto the undo stack.
   * Clears the redo stack since a new action invalidates future redos.
   */
  function pushHistory() {
    try {
      const snapshot = drawCtx.getImageData(0, 0, drawCanvas.width, drawCanvas.height);
      undoStack.push(snapshot);
      if (undoStack.length > MAX_HISTORY) {
        undoStack.shift();
      }
      redoStack.length = 0;
      updateHistoryButtons();
    } catch (e) {
      console.warn('Unable to save canvas history:', e);
    }
  }

  function undo() {
    if (undoStack.length === 0) return;
    try {
      // Save current state to redo stack before reverting
      const current = drawCtx.getImageData(0, 0, drawCanvas.width, drawCanvas.height);
      redoStack.push(current);

      const previous = undoStack.pop();
      drawCtx.putImageData(previous, 0, 0);
      updateHistoryButtons();
    } catch (e) {
      console.warn('Undo failed:', e);
    }
  }

  function redo() {
    if (redoStack.length === 0) return;
    try {
      const current = drawCtx.getImageData(0, 0, drawCanvas.width, drawCanvas.height);
      undoStack.push(current);

      const next = redoStack.pop();
      drawCtx.putImageData(next, 0, 0);
      updateHistoryButtons();
    } catch (e) {
      console.warn('Redo failed:', e);
    }
  }

  function updateHistoryButtons() {
    undoBtn.disabled = undoStack.length === 0;
    redoBtn.disabled = redoStack.length === 0;
  }

  /* ------------------------------------------------------------------ */
  /* Drawing Helpers                                                      */
  /* ------------------------------------------------------------------ */

  /**
   * Draw a line segment from (x1, y1) to (x2, y2) on the drawing canvas.
   */
  function drawLine(x1, y1, x2, y2) {
    drawCtx.strokeStyle = brushColor;
    drawCtx.lineWidth = brushSize;
    drawCtx.lineCap = 'round';
    drawCtx.lineJoin = 'round';
    drawCtx.beginPath();
    drawCtx.moveTo(x1, y1);
    drawCtx.lineTo(x2, y2);
    drawCtx.stroke();
  }

  /**
   * Clear the entire drawing canvas (used by "open palm" gesture and Clear button).
   */
  function clearCanvas() {
    pushHistory();
    drawCtx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
  }

  /**
   * Save the current drawing canvas as a downloadable PNG file.
   */
  function saveDrawing() {
    try {
      const link = document.createElement('a');
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      link.download = `air-drawing-${timestamp}.png`;
      link.href = drawCanvas.toDataURL('image/png');
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (e) {
      showError('Failed to save the drawing. Your browser may not support this feature.');
    }
  }

  /* ------------------------------------------------------------------ */
  /* UI: Status Badge                                                     */
  /* ------------------------------------------------------------------ */

  const STATUS_CONFIG = {
    idle: { label: 'No hand detected', className: 'status-idle' },
    draw: { label: 'Drawing', className: 'status-draw' },
    erase: { label: 'Erasing canvas...', className: 'status-erase' },
    pause: { label: 'Paused', className: 'status-pause' },
    move: { label: 'Moving (pinch)', className: 'status-move' },
  };

  /**
   * Update the on-screen status badge to reflect the current gesture.
   */
  function setStatus(gestureKey) {
    if (gestureKey === currentGesture) return; // avoid redundant DOM writes
    currentGesture = gestureKey;

    const config = STATUS_CONFIG[gestureKey] || STATUS_CONFIG.idle;
    statusText.textContent = config.label;

    // Remove all status-* classes, then apply the matching one
    statusBadge.className = 'status-badge ' + config.className;
  }

  /* ------------------------------------------------------------------ */
  /* UI: Loading & Error Overlays                                         */
  /* ------------------------------------------------------------------ */

  function setLoading(isLoading, message) {
    if (message) loadingText.textContent = message;
    loadingOverlay.classList.toggle('hidden', !isLoading);
  }

  function showError(message) {
    errorText.textContent = message;
    errorOverlay.classList.remove('hidden');
    setLoading(false);
  }

  function hideError() {
    errorOverlay.classList.add('hidden');
  }

  /* ------------------------------------------------------------------ */
  /* Gesture Detection                                                    */
  /* ------------------------------------------------------------------ */

  // MediaPipe Hand landmark indices reference:
  // 0: wrist
  // Thumb: 1-4 (4 = tip)
  // Index: 5-8 (8 = tip)
  // Middle: 9-12 (12 = tip)
  // Ring: 13-16 (16 = tip)
  // Pinky: 17-20 (20 = tip)

  const FINGER_TIPS = { index: 8, middle: 12, ring: 16, pinky: 20 };
  const FINGER_PIPS = { index: 6, middle: 10, ring: 14, pinky: 18 };

  /**
   * Determine whether a given finger is "extended" (straight/up) by comparing
   * the y-coordinate of its tip vs its PIP joint. In normalized image
   * coordinates, smaller y = higher on screen, so an extended finger's tip
   * will have a smaller y than its PIP joint.
   */
  function isFingerExtended(landmarks, tipIdx, pipIdx) {
    return landmarks[tipIdx].y < landmarks[pipIdx].y - 0.02;
  }

  /**
   * Thumb extension check uses x-distance from the palm since the thumb
   * moves mostly horizontally relative to the hand's orientation.
   */
  function isThumbExtended(landmarks) {
    const thumbTip = landmarks[4];
    const thumbMcp = landmarks[2];
    const wrist = landmarks[0];
    // Distance from wrist to thumb tip vs wrist to thumb mcp
    const distTip = Math.hypot(thumbTip.x - wrist.x, thumbTip.y - wrist.y);
    const distMcp = Math.hypot(thumbMcp.x - wrist.x, thumbMcp.y - wrist.y);
    return distTip > distMcp * 1.15;
  }

  /**
   * Calculate Euclidean distance between two landmarks (normalized coords).
   */
  function landmarkDistance(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  /**
   * Analyze the landmarks of a single hand and return a gesture descriptor:
   * { type: 'draw' | 'erase' | 'pause' | 'move', x, y }
   * where x/y are normalized [0,1] coordinates of the active "pointer"
   * (typically the index fingertip).
   */
  function classifyGesture(landmarks) {
    const indexExtended = isFingerExtended(landmarks, FINGER_TIPS.index, FINGER_PIPS.index);
    const middleExtended = isFingerExtended(landmarks, FINGER_TIPS.middle, FINGER_PIPS.middle);
    const ringExtended = isFingerExtended(landmarks, FINGER_TIPS.ring, FINGER_PIPS.ring);
    const pinkyExtended = isFingerExtended(landmarks, FINGER_TIPS.pinky, FINGER_PIPS.pinky);
    const thumbExtended = isThumbExtended(landmarks);

    const indexTip = landmarks[FINGER_TIPS.index];
    const thumbTip = landmarks[4];

    // Pinch detection: thumb tip close to index tip (normalized distance)
    const pinchDistance = landmarkDistance(thumbTip, indexTip);
    const PINCH_THRESHOLD = 0.05;

    const extendedCount = [indexExtended, middleExtended, ringExtended, pinkyExtended]
      .filter(Boolean).length;

    // Pointer position is always the index fingertip
    const pointer = { x: indexTip.x, y: indexTip.y };

    // 1. Pinch gesture takes priority for "move" -> reposition without drawing
    if (pinchDistance < PINCH_THRESHOLD) {
      return { type: 'move', x: pointer.x, y: pointer.y };
    }

    // 2. Open palm: all four fingers + thumb extended -> erase
    if (indexExtended && middleExtended && ringExtended && pinkyExtended && thumbExtended) {
      return { type: 'erase', x: pointer.x, y: pointer.y };
    }

    // 3. Closed fist: no fingers extended -> pause
    if (extendedCount === 0 && !thumbExtended) {
      return { type: 'pause', x: pointer.x, y: pointer.y };
    }

    // 4. One finger up (index only, others curled) -> draw
    if (indexExtended && !middleExtended && !ringExtended && !pinkyExtended) {
      return { type: 'draw', x: pointer.x, y: pointer.y };
    }

    // Default: treat ambiguous poses as pause (no drawing) to avoid stray marks
    return { type: 'pause', x: pointer.x, y: pointer.y };
  }

  /* ------------------------------------------------------------------ */
  /* MediaPipe Hands Result Handling                                      */
  /* ------------------------------------------------------------------ */

  // Track whether we've already triggered an erase for the current
  // "open palm" hold, so we don't clear repeatedly every single frame.
  let eraseTriggeredForThisGesture = false;

  /**
   * Called by MediaPipe Hands for every processed video frame.
   * @param {object} results - MediaPipe Hands results object
   */
  function onHandsResults(results) {
    // Clear overlay (skeleton) canvas each frame
    overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);

    if (!results.multiHandLandmarks || results.multiHandLandmarks.length === 0) {
      // No hand detected: pause drawing, reset stroke continuity
      setStatus('idle');
      isDrawing = false;
      lastX = null;
      lastY = null;
      eraseTriggeredForThisGesture = false;
      return;
    }

    const landmarks = results.multiHandLandmarks[0]; // Use first detected hand

    // Draw hand skeleton on overlay canvas if enabled
    if (toggleSkeleton.checked && window.drawConnectors && window.drawLandmarks) {
      window.drawConnectors(overlayCtx, landmarks, window.HAND_CONNECTIONS, {
        color: '#00e0ff',
        lineWidth: 2,
      });
      window.drawLandmarks(overlayCtx, landmarks, {
        color: '#ffffff',
        lineWidth: 1,
        radius: 3,
      });
    }

    const gesture = classifyGesture(landmarks);

    // Convert normalized coordinates to canvas pixel coordinates.
    // NOTE: The video/overlay are mirrored via CSS (scaleX(-1)) for natural
    // interaction, but the drawing canvas is NOT mirrored. To keep the
    // drawn point aligned with where the user sees their fingertip on the
    // mirrored video, we flip the x-coordinate here.
    const canvasX = (1 - gesture.x) * drawCanvas.width;
    const canvasY = gesture.y * drawCanvas.height;

    switch (gesture.type) {
      case 'draw': {
        setStatus('draw');
        eraseTriggeredForThisGesture = false;

        if (!isDrawing) {
          // Starting a new stroke: save history snapshot first
          pushHistory();
          isDrawing = true;
          lastX = canvasX;
          lastY = canvasY;
        } else if (lastX !== null && lastY !== null) {
          drawLine(lastX, lastY, canvasX, canvasY);
          lastX = canvasX;
          lastY = canvasY;
        }
        break;
      }

      case 'erase': {
        setStatus('erase');
        isDrawing = false;
        lastX = null;
        lastY = null;

        // Trigger erase only once per gesture "hold" to avoid wiping
        // the undo history on every single frame.
        if (!eraseTriggeredForThisGesture) {
          clearCanvas();
          eraseTriggeredForThisGesture = true;
        }
        break;
      }

      case 'pause': {
        setStatus('pause');
        isDrawing = false;
        lastX = null;
        lastY = null;
        eraseTriggeredForThisGesture = false;
        break;
      }

      case 'move': {
        setStatus('move');
        // Move the drawing position WITHOUT drawing a line.
        // Update lastX/lastY so the next "draw" frame starts fresh
        // from this new position rather than connecting back to the
        // old stroke location.
        isDrawing = false;
        lastX = canvasX;
        lastY = canvasY;
        eraseTriggeredForThisGesture = false;
        break;
      }

      default: {
        setStatus('idle');
        isDrawing = false;
        lastX = null;
        lastY = null;
        eraseTriggeredForThisGesture = false;
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* MediaPipe Hands & Camera Initialization                              */
  /* ------------------------------------------------------------------ */

  /**
   * Initialize MediaPipe Hands model and start the camera feed.
   * Wraps setup in try/catch and provides user-facing error messages
   * for common failure modes (no camera, permission denied, no HTTPS,
   * MediaPipe library failing to load, etc).
   */
  async function initHandTracking() {
    hideError();
    setLoading(true, 'Checking browser support...');

    // 1. Verify required browser APIs exist
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showError(
        'Your browser does not support webcam access (getUserMedia API missing). ' +
        'Please use an up-to-date version of Chrome, Edge, or Firefox, and ensure the page is served over HTTPS or localhost.'
      );
      return;
    }

    // 2. Verify MediaPipe scripts loaded successfully from CDN
    if (typeof Hands === 'undefined' || typeof Camera === 'undefined') {
      showError(
        'Failed to load the MediaPipe Hands library from the CDN. ' +
        'Please check your internet connection and refresh the page.'
      );
      return;
    }

    try {
      setLoading(true, 'Loading hand-tracking model...');

      // Initialize the Hands model
      handsModel = new Hands({
        locateFile: (file) =>
          `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`,
      });

      handsModel.setOptions({
        maxNumHands: 1,
        modelComplexity: 1,
        minDetectionConfidence: 0.6,
        minTrackingConfidence: 0.6,
      });

      handsModel.onResults(onHandsResults);

      setLoading(true, 'Requesting camera access...');

      // Initialize camera utility, which will repeatedly send frames to handsModel
      camera = new Camera(videoElement, {
        onFrame: async () => {
          try {
            await handsModel.send({ image: videoElement });
          } catch (frameErr) {
            // Non-fatal per-frame errors are logged but don't crash the app
            console.warn('Frame processing error:', frameErr);
          }
        },
        width: 640,
        height: 480,
      });

      await camera.start();

      // Once the video has metadata, size canvases to match
      videoElement.addEventListener('loadedmetadata', resizeCanvases, { once: true });
      // Also resize after a short delay in case metadata already fired
      setTimeout(resizeCanvases, 300);

      setLoading(false);
      setStatus('idle');
    } catch (err) {
      console.error('Camera/MediaPipe initialization error:', err);

      let message = 'An unexpected error occurred while starting the camera or hand-tracking model.';

      if (err && err.name === 'NotAllowedError') {
        message = 'Camera access was denied. Please allow camera permissions in your browser settings and click Retry.';
      } else if (err && err.name === 'NotFoundError') {
        message = 'No camera was found on this device. Please connect a webcam and click Retry.';
      } else if (err && err.name === 'NotReadableError') {
        message = 'The camera is already in use by another application. Close other apps using the camera and click Retry.';
      } else if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
        message = 'Camera access requires a secure context (HTTPS or localhost). Please serve this page over HTTPS.';
      }

      showError(message);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Control Event Listeners                                              */
  /* ------------------------------------------------------------------ */

  // Color picker
  colorPicker.addEventListener('input', (e) => {
    brushColor = e.target.value;
  });

  // Preset color swatches
  presetColors.forEach((btn) => {
    btn.addEventListener('click', () => {
      const color = btn.getAttribute('data-color');
      brushColor = color;
      colorPicker.value = color;
    });
  });

  // Brush size slider
  brushSizeInput.addEventListener('input', (e) => {
    brushSize = parseInt(e.target.value, 10);
    brushSizeValue.textContent = brushSize;
  });

  // Undo / Redo / Clear / Save buttons
  undoBtn.addEventListener('click', undo);
  redoBtn.addEventListener('click', redo);
  clearBtn.addEventListener('click', clearCanvas);
  saveBtn.addEventListener('click', saveDrawing);

  // Camera feed toggle
  toggleCamera.addEventListener('change', () => {
    videoWrapper.classList.toggle('hide-camera', !toggleCamera.checked);
  });

  // Skeleton overlay toggle
  toggleSkeleton.addEventListener('change', () => {
    videoWrapper.classList.toggle('hide-skeleton', !toggleSkeleton.checked);
    if (!toggleSkeleton.checked) {
      overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    }
  });

  // Retry button on error overlay
  retryBtn.addEventListener('click', () => {
    // Stop any existing camera before retrying
    if (camera && typeof camera.stop === 'function') {
      try {
        camera.stop();
      } catch (e) {
        /* ignore stop errors */
      }
    }
    initHandTracking();
  });

  // Keyboard shortcuts: Ctrl/Cmd + Z (undo), Ctrl/Cmd + Y or Shift+Z (redo), Ctrl/Cmd + S (save)
  window.addEventListener('keydown', (e) => {
    const ctrlOrCmd = e.ctrlKey || e.metaKey;
    if (!ctrlOrCmd) return;

    const key = e.key.toLowerCase();

    if (key === 'z' && !e.shiftKey) {
      e.preventDefault();
      undo();
    } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
      e.preventDefault();
      redo();
    } else if (key === 's') {
      e.preventDefault();
      saveDrawing();
    }
  });

  /* ------------------------------------------------------------------ */
  /* Initialization                                                       */
  /* ------------------------------------------------------------------ */

  // Initial canvas sizing (before camera loads, so layout doesn't jump)
  resizeCanvases();
  updateHistoryButtons();

  // Kick off camera + hand-tracking setup
  initHandTracking();

})();
