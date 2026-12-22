import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MANUAL_URL, placeCard, type Rect, TOUR_STEPS, type TourView } from './tour.ts';

/** How long to wait for a step's element after switching tabs, before showing its card in the middle. */
const FIND_MS = 1500;

function findTarget(name: string | undefined): HTMLElement | null {
  return name ? document.querySelector<HTMLElement>(`[data-tour="${name}"]`) : null;
}

function rectOf(el: HTMLElement | null): Rect | undefined {
  if (!el) return undefined;
  const r = el.getBoundingClientRect();
  if (!r.width && !r.height) return undefined;
  return { top: r.top, left: r.left, width: r.width, height: r.height };
}

/**
 * The guided tour: a spotlight on one part of the app at a time, with a card
 * that says what it is for. It switches tabs as it goes and puts the tab the
 * person was on back when it ends.
 */
export function Tour(props: { view: TourView; setView: (v: TourView) => void; onClose: () => void }) {
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<Rect>();
  const [pos, setPos] = useState<{ top: number; left: number }>();
  const card = useRef<HTMLDivElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const startView = useRef(props.view);
  const step = TOUR_STEPS[index]!;
  const last = index === TOUR_STEPS.length - 1;

  const close = () => {
    props.setView(startView.current);
    props.onClose();
  };

  // Show the step's tab, then wait for its element to appear.
  useEffect(() => {
    props.setView(step.view);
    setRect(undefined);
    if (!step.target) return;
    let frame = 0;
    const until = performance.now() + FIND_MS;
    const look = () => {
      const el = findTarget(step.target);
      if (el) {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        setRect(rectOf(el));
      } else if (performance.now() < until) frame = requestAnimationFrame(look);
    };
    frame = requestAnimationFrame(look);
    return () => cancelAnimationFrame(frame);
    // props.setView changes identity on every render of App; the step is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index]);

  // Follow the element when the window is resized or scrolled.
  useEffect(() => {
    const follow = () => setRect(rectOf(findTarget(step.target)));
    window.addEventListener('resize', follow);
    window.addEventListener('scroll', follow, true);
    return () => {
      window.removeEventListener('resize', follow);
      window.removeEventListener('scroll', follow, true);
    };
  }, [step.target]);

  useLayoutEffect(() => {
    const box = card.current;
    if (!box) return;
    const p = placeCard(
      rect,
      { width: box.offsetWidth, height: box.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
    );
    setPos({ top: p.top, left: p.left });
  }, [rect, index]);

  useEffect(() => next.current?.focus(), [index]);

  // Escape closes, the arrow keys step, wherever the focus is.
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowRight' && !last) setIndex(index + 1);
    else if (e.key === 'ArrowLeft' && index > 0) setIndex(index - 1);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const pad = 6;
  return (
    <div className="tour">
      {rect ? (
        <div
          className="tour-spot"
          style={{
            top: rect.top - pad,
            left: rect.left - pad,
            width: rect.width + pad * 2,
            height: rect.height + pad * 2,
          }}
        />
      ) : (
        <div className="tour-shade" />
      )}
      <div
        ref={card}
        className="tour-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tour-title"
        aria-describedby="tour-text"
        // Invisible, but focusable, until it has been placed.
        style={pos ? { top: pos.top, left: pos.left } : { opacity: 0 }}
      >
        <p className="tour-count">
          {index + 1} of {TOUR_STEPS.length}
        </p>
        <h2 id="tour-title">{step.title}</h2>
        <p id="tour-text">{step.text}</p>
        {last ? (
          <p>
            <a href={MANUAL_URL} target="_blank" rel="noreferrer">
              Open the manual
            </a>
          </p>
        ) : null}
        <div className="tour-actions">
          <button type="button" className="tour-skip" onClick={close}>
            {last ? 'Close' : 'Skip the tour'}
          </button>
          {index > 0 ? (
            <button type="button" onClick={() => setIndex(index - 1)}>
              Back
            </button>
          ) : null}
          <button ref={next} type="button" className="primary" onClick={() => (last ? close() : setIndex(index + 1))}>
            {last ? 'Done' : index === 0 ? 'Show me' : 'Next'}
          </button>
        </div>
      </div>
    </div>
  );
}
