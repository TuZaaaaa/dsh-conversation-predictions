window.__ModuleLoader__.load({
  id: '@local/dsh-conversation-predictions',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useLayoutEffect, useRef, useState } = React;

    const NS = 'conversation-predictions';
    /** Host route, addressed document-relatively like every shipped app route. */
    const ROUTE = 'conversation-predictions/predict';
    /** Idle pause before asking: a mid-thought pause should not spend a request. */
    const PREDICT_DELAY_MS = 1500;

    const EN = {
      accept: 'Tab to accept',
      dismiss: 'Esc to dismiss',
      hint: 'Predicted next message',
    };

    const ZH = {
      accept: 'Tab 接受',
      dismiss: 'Esc 忽略',
      hint: '预测的下一句',
    };

    const CSS = `
.dcp-layer{position:absolute;top:0;left:0;right:0;height:0;z-index:1;pointer-events:none}
.dcp-ghost{position:absolute;display:flex;align-items:center;gap:8px;overflow:hidden;white-space:nowrap;border-radius:2px;background:var(--dsw-specific-input-major);color:var(--dsw-alias-label-caption)}
.dcp-caret{position:absolute;left:0;top:50%;width:1px;height:1.1em;transform:translateY(-50%);background:var(--dsw-alias-label-secondary);animation:dcp-blink 1.06s step-end infinite}
.dcp-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dcp-key{flex:0 0 auto;margin-left:auto;padding:0 4px;border:1px solid var(--dsw-alias-border-l1);border-radius:4px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-caption);font-size:10px;line-height:14px}
@keyframes dcp-blink{0%,100%{opacity:1}50%{opacity:0}}
@media (prefers-reduced-motion:reduce){.dcp-caret{animation:none}}
`;

    /**
     * Handles the fixed-key listener installed in apply() calls. The mounted
     * occupant is the only owner of a prediction, so it fills and clears them.
     */
    const live = { accept: undefined, dismiss: undefined };

    function acceptPrediction() {
      return live.accept !== undefined && live.accept() === true;
    }

    function dismissPrediction() {
      if (live.dismiss !== undefined) live.dismiss();
    }

    /** Read one pixel length; CSS can hand back non-px units in theory. */
    function pxOf(value, fallback) {
      const parsed = Number.parseFloat(value ?? '');
      return Number.isFinite(parsed) ? parsed : fallback;
    }

    /**
     * In-composer ghost line. The composer's own placeholder owns the first
     * draft line whenever the draft is empty, so the suggestion paints in the
     * same place on top of it: a card-colored panel, the prediction, and a Tab
     * keycap. Geometry and font come from the live placeholder element, which
     * already accounts for attachments, font-size preferences and viewport
     * changes.
     */
    function PredictionGhost(props) {
      const { sessionId, useInput, useSessionStatus, inputActions, t } = props;
      const draft = useInput((state) => state.draft);
      const phase = useInput((state) => state.phase);
      const running = useSessionStatus((status) => status.get(sessionId)?.running === true);
      const [text, setText] = useState('');
      const [box, setBox] = useState(null);
      const [caret, setCaret] = useState(false);
      const layerRef = useRef(null);
      const textRef = useRef('');
      textRef.current = text;
      /** Only a ghost the user can actually see may be accepted by Tab. */
      const visibleRef = useRef(false);

      // A prediction is only useful for an empty draft the model may fill, and
      // only while nothing is being admitted or generated.
      const wanted = draft === '' && phase === 'plain' && !running;
      const visible = wanted && text !== '' && box !== null;
      visibleRef.current = visible;

      // The Host caches per log length, so re-asking on every idle transition
      // costs one request per turn at most. The short delay keeps a pause
      // mid-thought from spending one, and a hidden tab never asks.
      useEffect(() => {
        if (!wanted) return undefined;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return undefined;
        const controller = new AbortController();
        let alive = true;
        const timer = setTimeout(() => {
          fetch(ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId }),
            signal: controller.signal,
          })
            .then((response) => (response.ok ? response.json() : null))
            .then((data) => {
              if (!alive) return;
              const next = data !== null && typeof data.text === 'string' ? data.text.trim() : '';
              setText(next);
            })
            .catch(() => {
              // Transport failure and refusal share one outcome: no prediction.
              if (alive) setText('');
            });
        }, PREDICT_DELAY_MS);
        return () => {
          alive = false;
          clearTimeout(timer);
          controller.abort();
        };
      }, [wanted, sessionId]);

      useEffect(() => {
        live.accept = () => {
          if (!visibleRef.current) return false;
          const value = textRef.current;
          if (value === '') return false;
          setText('');
          try {
            inputActions.setDraft(value);
          } catch {
            return false;
          }
          return true;
        };
        live.dismiss = () => { setText('') };
        return () => {
          live.accept = undefined;
          live.dismiss = undefined;
        };
      }, [inputActions]);

      /**
       * Measure the empty-draft line from the host's own placeholder. Returns
       * nothing while that placeholder is absent or hidden, because then the
       * line is not ours to paint.
       */
      const measureRef = useRef(() => {});
      measureRef.current = () => {
        const layer = layerRef.current;
        const card = layer === null ? null : layer.closest('[data-composer-card]');
        const placeholder = card === null ? null : card.querySelector('[data-composer-placeholder]');
        if (card === null || placeholder === null) {
          setBox(null);
          setCaret(false);
          return;
        }
        const placeholderStyle = window.getComputedStyle(placeholder);
        if (placeholderStyle.visibility === 'hidden' || placeholderStyle.display === 'none') {
          setBox(null);
          return;
        }
        const target = placeholder.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        if (target.width === 0 || target.height === 0) {
          setBox(null);
          return;
        }
        const editor = card.querySelector('[contenteditable="true"], [contenteditable=""]');
        const focused = editor !== null
          && (document.activeElement === editor || editor.contains(document.activeElement));
        setBox({
          left: target.left - cardRect.left,
          top: target.top - cardRect.top,
          width: target.width,
          height: target.height,
          fontSize: placeholderStyle.fontSize,
          lineHeight: pxOf(placeholderStyle.lineHeight, target.height) + 'px',
          fontFamily: placeholderStyle.fontFamily,
          fontWeight: placeholderStyle.fontWeight,
          letterSpacing: placeholderStyle.letterSpacing,
        });
        setCaret(focused);
      };

      // Re-measure whenever the line might have moved: a new prediction, a
      // Session switch, or any card resize (attachments, font preference).
      useLayoutEffect(() => { measureRef.current() }, [wanted, text, sessionId]);

      useEffect(() => {
        const measure = () => { measureRef.current() };
        const layer = layerRef.current;
        const card = layer === null ? null : layer.closest('[data-composer-card]');
        if (card !== null && typeof ResizeObserver === 'function') {
          const observer = new ResizeObserver(measure);
          observer.observe(card);
          const cleanObserver = () => { observer.disconnect() };
          window.addEventListener('resize', measure);
          document.addEventListener('focusin', measure);
          document.addEventListener('focusout', measure);
          return () => {
            cleanObserver();
            window.removeEventListener('resize', measure);
            document.removeEventListener('focusin', measure);
            document.removeEventListener('focusout', measure);
          };
        }
        return undefined;
      }, []);

      const label = `${t('accept')} · ${t('dismiss')}`;
      return h(
        React.Fragment,
        null,
        h('style', null, CSS),
        h(
          'div',
          { className: 'dcp-layer', ref: layerRef },
          visible
            ? h(
              'div',
              {
                className: 'dcp-ghost',
                role: 'status',
                'aria-label': `${t('hint')}: ${text}. ${label}`,
                style: {
                  left: `${box.left}px`,
                  top: `${box.top}px`,
                  width: `${box.width}px`,
                  height: `${box.height}px`,
                  fontSize: box.fontSize,
                  lineHeight: box.lineHeight,
                  fontFamily: box.fontFamily,
                  fontWeight: box.fontWeight,
                  letterSpacing: box.letterSpacing,
                },
              },
              caret ? h('span', { className: 'dcp-caret', 'aria-hidden': true }) : null,
              h('span', { className: 'dcp-text', 'aria-hidden': true }, text),
              h('span', { className: 'dcp-key', 'aria-hidden': true }, 'Tab'),
            )
            : null,
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const locale = ctx.get('locale');
        if (locale && typeof locale.register === 'function') {
          ctx.effect(() => locale.register(NS, { en: EN, zh: ZH }), 'conversation-predictions: dictionaries');
        }

        ctx.effect(() => ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register(
          {
            name: 'conversation.input.overlay',
            id: 'conversation-predictions',
            order: 50,
            locale: NS,
          },
          PredictionGhost,
        )), 'conversation-predictions: in-composer entry');

        // Tab/Esc: the shared keyboard layer hands every fixed gesture to its
        // observers at window bubble, after the composer's own editor, so Tab
        // is only consumed while this composer shows a ghost to accept.
        ctx.effect(() => {
          const shortcuts = ctx.get('shortcuts');
          if (!shortcuts || typeof shortcuts.observeFixedInput !== 'function') return () => {};
          return shortcuts.observeFixedInput((input) => {
            if (input.type !== 'keydown') return;
            const { gesture, context } = input;
            if (gesture.composing || gesture.repeat || gesture.defaultPrevented) return;
            if (context.modal !== null) return;
            if (gesture.control || gesture.alt || gesture.meta || gesture.shift) return;
            const target = context.target;
            if (!target || typeof target.closest !== 'function') return;
            if (target.closest('[data-composer-card]') === null) return;
            if (gesture.code === 'Tab') {
              if (acceptPrediction()) input.consume();
              return;
            }
            if (gesture.code === 'Escape') dismissPrediction();
          });
        }, 'conversation-predictions: Tab and Escape');
      },
    };
  },
});
