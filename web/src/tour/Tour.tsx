import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Paper from "@mui/material/Paper";
import Typography from "@mui/material/Typography";
import { TOUR_STEPS } from "./steps";

const CARD_WIDTH = 340;
const FALLBACK_CARD_HEIGHT = 220;
const MARGIN = 14;
const MAX_RESOLVE_ATTEMPTS = 12;
const RETRY_DELAY_MS = 50;

export type TourDoneReason = "complete" | "skip";

/**
 * Compute floating card coordinates relative to the highlighted anchor.
 *
 * For left-rail sidebar items on desktop viewports, places the card cleanly to
 * the right of the anchor so it never covers sibling nav items. Falls back to
 * below/above when horizontal room is tight (e.g. mobile or wide page elements),
 * always clamped inside the viewport using the card's measured height.
 */
function computeCardPosition(
  rect: DOMRect | null,
  cardHeight: number,
): { top: number; left: number } {
  if (!rect) return { top: MARGIN, left: MARGIN };

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const height = cardHeight > 0 ? cardHeight : FALLBACK_CARD_HEIGHT;

  // Prefer right of narrow rail anchors when there is comfortable room.
  const canPlaceRight =
    rect.width <= 320 && rect.right + MARGIN + CARD_WIDTH + MARGIN <= vw;

  if (canPlaceRight) {
    const left = rect.right + MARGIN;
    const clampedTop = Math.min(
      Math.max(MARGIN, rect.top),
      Math.max(MARGIN, vh - height - MARGIN),
    );
    return { top: clampedTop, left };
  }

  let left = Math.max(MARGIN, rect.left);
  const maxLeft = Math.max(MARGIN, vw - CARD_WIDTH - MARGIN);
  if (left > maxLeft) left = maxLeft;

  let top = rect.bottom + MARGIN;
  if (top + height + MARGIN > vh) {
    const above = rect.top - height - MARGIN;
    top = above >= MARGIN ? above : Math.max(MARGIN, vh - height - MARGIN);
  }
  return { top, left };
}

/**
 * A coach-mark guided tour. Walks through TOUR_STEPS, resolving each step's
 * `data-tour` anchor in the live DOM, highlighting it with a ring and floating
 * an explanatory card beside it. Supports keyboard navigation (ArrowLeft,
 * ArrowRight, Escape), direction-aware skipping when an anchor is missing, and
 * lazy-route mount settling.
 */
export function Tour({ onDone }: { onDone: (reason?: TourDoneReason) => void }) {
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const [cardHeight, setCardHeight] = useState(FALLBACK_CARD_HEIGHT);
  const location = useLocation();
  const navigate = useNavigate();

  const directionRef = useRef<1 | -1>(1);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  const step = TOUR_STEPS[index];
  const isFirst = index === 0;
  const isLast = index === TOUR_STEPS.length - 1;

  // Resolve the current step's anchor, navigating first when the step lives on
  // another page. Polls briefly so lazy-loaded routes can finish mounting before
  // skipping in the direction the user was moving.
  useEffect(() => {
    if (!step) return;

    if (step.navigateTo && step.navigateTo !== location.pathname) {
      navigateRef.current(step.navigateTo);
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const skip = () => {
      if (cancelled) return;
      const dir = directionRef.current;
      if (dir < 0) {
        if (index > 0) {
          setIndex((i) => Math.max(0, i - 1));
        } else {
          // Reached start while stepping back over missing anchors; advance forward.
          directionRef.current = 1;
          if (isLast) onDoneRef.current("complete");
          else setIndex((i) => i + 1);
        }
        return;
      }
      if (isLast) onDoneRef.current("complete");
      else setIndex((i) => i + 1);
    };

    const resolve = (attempt: number) => {
      if (cancelled) return;
      const el = document.querySelector(`[data-tour="${step.anchor}"]`);
      if (el instanceof HTMLElement) {
        el.scrollIntoView?.({ block: "nearest" });
        setRect(el.getBoundingClientRect());
        return;
      }
      if (attempt < MAX_RESOLVE_ATTEMPTS) {
        timer = setTimeout(() => resolve(attempt + 1), RETRY_DELAY_MS);
        return;
      }
      skip();
    };

    setRect(null);
    resolve(0);

    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, location.pathname]);

  // Measure actual card height after each step renders so viewport clamping is exact.
  useLayoutEffect(() => {
    const h = cardRef.current?.getBoundingClientRect().height;
    if (h && h > 0) setCardHeight(h);
  }, [index, rect]);

  // Keep the ring/card aligned to the anchor as the viewport moves.
  useEffect(() => {
    if (!step) return;
    const recompute = () => {
      const el = document.querySelector(`[data-tour="${step.anchor}"]`);
      if (el instanceof HTMLElement) setRect(el.getBoundingClientRect());
    };
    window.addEventListener("resize", recompute);
    window.addEventListener("scroll", recompute, true);
    return () => {
      window.removeEventListener("resize", recompute);
      window.removeEventListener("scroll", recompute, true);
    };
  }, [step]);

  // Keyboard navigation: Escape skips, ArrowLeft goes back, ArrowRight advances.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onDoneRef.current("skip");
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        directionRef.current = 1;
        if (isLast) onDoneRef.current("complete");
        else setIndex((i) => Math.min(TOUR_STEPS.length - 1, i + 1));
      } else if (e.key === "ArrowLeft" && !isFirst) {
        e.preventDefault();
        directionRef.current = -1;
        setIndex((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isFirst, isLast]);

  if (!step) return null;

  const goBack = () => {
    directionRef.current = -1;
    setIndex((i) => Math.max(0, i - 1));
  };
  const goNext = () => {
    directionRef.current = 1;
    if (isLast) onDone("complete");
    else setIndex((i) => i + 1);
  };

  const { top: cardTop, left: cardLeft } = computeCardPosition(rect, cardHeight);

  return (
    <Box
      role="dialog"
      aria-modal="true"
      aria-label="Guided tour"
      sx={{ position: "fixed", inset: 0, zIndex: 1400, pointerEvents: "auto" }}
    >
      {/* Dimmed click-shield when anchor rect is not yet resolved */}
      {!rect && (
        <Box
          aria-hidden
          sx={{
            position: "fixed",
            inset: 0,
            bgcolor: "rgba(0, 0, 0, 0.35)",
          }}
        />
      )}
      {rect && (
        <Box
          aria-hidden
          sx={{
            position: "fixed",
            top: rect.top - 4,
            left: rect.left - 4,
            width: rect.width + 8,
            height: rect.height + 8,
            borderRadius: 1,
            border: "2px solid",
            borderColor: "var(--attest)",
            boxShadow: "0 0 0 9999px rgba(0, 0, 0, 0.5)",
            pointerEvents: "none",
          }}
        />
      )}
      <Paper
        ref={cardRef}
        elevation={8}
        sx={{
          position: "fixed",
          top: cardTop,
          left: cardLeft,
          width: CARD_WIDTH,
          maxWidth: "calc(100vw - 24px)",
          p: 2.5,
          pointerEvents: "auto",
        }}
      >
        <Typography
          variant="overline"
          sx={{
            display: "block",
            fontFamily: "var(--font-mono)",
            letterSpacing: "var(--track-eyebrow)",
            color: "var(--ink-soft)",
            mb: 0.5,
          }}
        >
          Step {index + 1} of {TOUR_STEPS.length}
        </Typography>
        <Typography variant="h6" gutterBottom sx={{ lineHeight: 1.25 }}>
          {step.title}
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          {step.body}
        </Typography>
        <Box sx={{ display: "flex", justifyContent: "space-between", gap: 1 }}>
          <Button size="small" onClick={() => onDone("skip")}>
            Skip
          </Button>
          <Box sx={{ display: "flex", gap: 1 }}>
            <Button size="small" disabled={isFirst} onClick={goBack}>
              Back
            </Button>
            <Button size="small" variant="contained" onClick={goNext}>
              {isLast ? "Done" : "Next"}
            </Button>
          </Box>
        </Box>
      </Paper>
    </Box>
  );
}
