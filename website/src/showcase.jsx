import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Player } from "@remotion/player";
import { animate } from "motion";
import { FEATURES } from "./features-data.js";
import { SCENES, SETTLED_FRAMES } from "./feature-scenes.jsx";
import { createFeatureStage } from "./stage3d.js";

function Showcase() {
  const reducedQuery = useRef(matchMedia("(prefers-reduced-motion: reduce)"));
  const [diagram, setDiagram] = useState(false);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(() => reducedQuery.current.matches);
  const [reduced, setReduced] = useState(() => reducedQuery.current.matches);
  const stageEl = useRef(null);
  const stageApi = useRef(null);
  const panelEl = useRef(null);
  const playerRef = useRef(null);
  const feature = FEATURES[index];

  useEffect(() => {
    const mq = reducedQuery.current;
    const onChange = () => {
      setReduced(mq.matches);
      if (mq.matches) setPaused(true);
    };
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  useEffect(() => {
    if (!stageEl.current) return;
    try {
      stageApi.current = createFeatureStage(
        stageEl.current,
        reducedQuery.current,
      );
      stageApi.current.setFeature(FEATURES[index].id);
      stageApi.current.setPaused(paused);
    } catch {
      stageApi.current = null;
    }
    return () => {
      stageApi.current?.dispose();
      stageApi.current = null;
    };
    // Mount WebGL stage once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    stageApi.current?.setFeature(feature.id);
    if (!reduced && panelEl.current) {
      animate(
        panelEl.current,
        { opacity: [0.35, 1], y: [10, 0] },
        { duration: 0.32, ease: [0.22, 1, 0.36, 1] },
      );
    }
  }, [feature.id, reduced]);

  useEffect(() => {
    stageApi.current?.setPaused(paused);
    const player = playerRef.current;
    if (!player) return;
    if (paused) {
      player.pause();
      player.seekTo(SETTLED_FRAMES[feature.id]);
    } else {
      player.play();
    }
  }, [paused, feature.id, diagram]);

  function onKeyDown(e) {
    const next = {
      ArrowRight: (index + 1) % FEATURES.length,
      ArrowLeft: (index - 1 + FEATURES.length) % FEATURES.length,
      Home: 0,
      End: FEATURES.length - 1,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    setIndex(next);
    e.currentTarget.children[next].focus();
  }

  function jumpToDetail() {
    const target = document.querySelector(feature.detailHref);
    if (!target) return;
    history.pushState(null, "", feature.detailHref);
    target.open = true;
    target.scrollIntoView({
      behavior: reduced ? "auto" : "smooth",
      block: "start",
    });
    if (!reduced) {
      animate(
        target,
        { backgroundColor: ["#efe2d2", "#f7f4eb"] },
        { duration: 0.9 },
      );
    }
  }

  const Scene = SCENES[feature.id];

  return (
    <div className="showcase-shell">
      <div className="showcase-bar">
        <div
          className="chapter-tabs"
          role="tablist"
          aria-label="Core features"
          onKeyDown={onKeyDown}
        >
          {FEATURES.map((item, i) => {
            const active = i === index;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={`tab-${item.id}`}
                aria-selected={active}
                aria-controls="feature-panel"
                tabIndex={active ? 0 : -1}
                className={active ? "chapter-tab is-active" : "chapter-tab"}
                onClick={() => setIndex(i)}
              >
                <span className="tab-num">{item.index}</span>
                <span>{item.tab}</span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="motion-toggle"
          aria-pressed={!paused}
          aria-label={paused ? "Resume motion" : "Pause motion"}
          onClick={() => setPaused((p) => !p)}
        >
          <span
            className={paused ? "status-dot is-paused" : "status-dot"}
            aria-hidden="true"
          />
          {paused ? "Static" : "Live"}
        </button>
      </div>

      <div
        id="feature-panel"
        role="tabpanel"
        aria-labelledby={`tab-${feature.id}`}
        className="feature-stage"
        ref={panelEl}
      >
        <div className="stage-visual">
          <div
            className="stage-3d"
            ref={stageEl}
            role="img"
            aria-label={`Interactive 3D illustration for ${feature.tab}`}
          >
            <img src="./computer.png" alt="" />
          </div>
          <div className="stage-caption">
            <span>{feature.eyebrow}</span>
            <span className="stage-chip" style={{ color: feature.accent }}>
              {feature.chip}
            </span>
          </div>
        </div>

        <div className="stage-copy">
          <div className="example-bar">
            <span>{diagram ? "How it works" : "T3 Code · Example"}</span>
            <button onClick={() => setDiagram(!diagram)}>
              {diagram ? "Show example" : "Show diagram"} ↔
            </button>
          </div>
          {!diagram ? (
            <div className="example">
              {feature.example.map(([label, line], i) => (
                <div key={i}>
                  <span>{label}</span>
                  <code>{line}</code>
                </div>
              ))}
            </div>
          ) : (
            <div className="remotion-frame">
              <Player
                key={feature.id}
                ref={playerRef}
                component={Scene}
                compositionWidth={640}
                compositionHeight={380}
                durationInFrames={120}
                fps={30}
                loop
                autoPlay={!paused}
                controls={false}
                initialFrame={SETTLED_FRAMES[feature.id]}
                initialVolume={0}
                showVolumeControls={false}
                acknowledgeRemotionLicense
                style={{ width: "100%", height: "100%" }}
              />
            </div>
          )}
          <h3>{feature.title}</h3>
          <p>{feature.summary}</p>
          <div className="stage-actions">
            <button type="button" className="stage-link" onClick={jumpToDetail}>
              Read details <span>↓</span>
            </button>
            <span className="stage-note">{feature.note}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

const mount = document.querySelector("#features-root");
if (mount) createRoot(mount).render(<Showcase />);
