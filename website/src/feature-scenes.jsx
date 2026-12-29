import React from "react";
import { useCurrentFrame, interpolate, spring, useVideoConfig } from "remotion";

const shell = {
  width: "100%",
  height: "100%",
  background: "#1c1a18",
  color: "#f7f4eb",
  fontFamily:
    '-apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif',
  padding: "36px 40px",
  boxSizing: "border-box",
  display: "flex",
  flexDirection: "column",
  justifyContent: "space-between",
};

const mono = {
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
};

const topRow = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  fontSize: 16,
  letterSpacing: "0.08em",
  color: "#cec6b8",
  ...mono,
};

function Dot({ color }) {
  return (
    <span
      style={{
        display: "inline-block",
        width: 10,
        height: 10,
        borderRadius: 99,
        background: color,
        marginRight: 10,
      }}
    />
  );
}

function StreamScene() {
  const frame = useCurrentFrame();
  const lines = [
    { t: "→ auth_ack · task scope subscribed", c: "#b5e3ac", at: 6 },
    { t: 'chunk 01 · "Checking sum()"', c: "#f7f4eb", at: 26 },
    { t: 'chunk 02 · "Fixing return a + b"', c: "#f7f4eb", at: 48 },
    { t: "✓ chat:done · woke in 12 ms", c: "#ff8557", at: 74 },
  ];
  const fallback = frame > 96;
  return (
    <div style={shell}>
      <div style={topRow}>
        <span>
          <Dot color="#ff8557" />
          /WS STREAM
        </span>
        <span>{fallback ? "POLL READY" : "LIVE"}</span>
      </div>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 11,
          fontSize: 21,
          ...mono,
        }}
      >
        {lines.map((line, i) => {
          const opacity = interpolate(frame, [line.at, line.at + 12], [0, 1], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
          });
          const y = interpolate(frame, [line.at, line.at + 12], [10, 0], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
          });
          return (
            <div
              key={i}
              style={{
                opacity,
                transform: `translateY(${y}px)`,
                color: line.c,
                padding: "9px 14px",
                borderRadius: 12,
                background: i === 3 ? "#2f241f" : "#262320",
              }}
            >
              {line.t}
            </div>
          );
        })}
      </div>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        {[0, 1, 2, 3, 4, 5].map((i) => {
          const h = 10 + Math.abs(Math.sin((frame + i * 9) * 0.14)) * 18;
          return (
            <div
              key={i}
              style={{
                width: 28,
                height: h,
                borderRadius: 4,
                background: i % 2 === 0 ? "#ff8557" : "#4b453e",
              }}
            />
          );
        })}
        <span
          style={{
            marginLeft: "auto",
            fontSize: 15,
            color: "#9e968a",
            ...mono,
          }}
        >
          emitChain · ordered
        </span>
      </div>
    </div>
  );
}

function ContextScene() {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const files = [
    { path: "src/app.ts", size: "14 KB", at: 8 },
    { path: "src/util.ts", size: "8 KB", at: 26 },
    { path: "src/types.ts", size: "6 KB", at: 44 },
  ];
  const bar = spring({ frame: frame - 10, fps, config: { damping: 18 } });
  return (
    <div style={shell}>
      <div style={topRow}>
        <span>
          <Dot color="#b5e3ac" />
          SQLITE PINNED
        </span>
        <span>LOCAL ONLY</span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {files.map((f) => {
          const enter = spring({
            frame: frame - f.at,
            fps,
            config: { damping: 16 },
          });
          return (
            <div
              key={f.path}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "16px 20px",
                borderRadius: 14,
                background: "#262320",
                border: "1px solid #3c3731",
                opacity: enter,
                transform: `translateX(${(1 - enter) * -18}px)`,
                fontSize: 22,
                ...mono,
              }}
            >
              <span>{f.path}</span>
              <span style={{ color: "#b5e3ac" }}>{f.size}</span>
            </div>
          );
        })}
      </div>
      <div>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            fontSize: 15,
            color: "#cec6b8",
            marginBottom: 8,
            ...mono,
          }}
        >
          <span>28 / 192 KiB used</span>
          <span>3 / 8 files</span>
        </div>
        <div style={{ height: 10, borderRadius: 99, background: "#312d28" }}>
          <div
            style={{
              height: "100%",
              width: `${Math.round(28 * bar)}%`,
              borderRadius: 99,
              background: "#b5e3ac",
            }}
          />
        </div>
      </div>
    </div>
  );
}

function DiffsScene() {
  const frame = useCurrentFrame();
  const applied = interpolate(frame, [68, 86], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  return (
    <div style={shell}>
      <div style={topRow}>
        <span>
          <Dot color="#ffd27d" />
          MC: REVIEW → APPLY
        </span>
        <span>ATOMIC</span>
      </div>
      <div
        style={{
          background: "#262320",
          borderRadius: 16,
          padding: "22px 24px",
          fontSize: 21,
          lineHeight: 1.75,
          ...mono,
        }}
      >
        <div style={{ color: "#9e968a", fontSize: 17 }}>
          src/total.ts &amp; src/format.ts
        </div>
        <div style={{ color: "#ff9b87" }}>− return a - b;</div>
        <div style={{ color: "#b5e3ac" }}>+ return a + b;</div>
        <div style={{ color: "#ff9b87", marginTop: 8 }}>
          − return `${"{n}"}`;
        </div>
        <div style={{ color: "#b5e3ac" }}>+ return n.toFixed(2);</div>
      </div>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          fontSize: 17,
          ...mono,
        }}
      >
        <span style={{ color: "#ffd27d" }}>
          {applied > 0.5 ? "✓ Snapshot match · Applied" : "Checking snapshots…"}
        </span>
        <span
          style={{
            padding: "8px 14px",
            borderRadius: 99,
            background: applied > 0.5 ? "#2e3d2b" : "#383024",
            color: applied > 0.5 ? "#b5e3ac" : "#ffd27d",
            transform: `scale(${0.95 + applied * 0.05})`,
          }}
        >
          {applied > 0.5 ? "2 files updated" : "Awaiting approval"}
        </span>
      </div>
    </div>
  );
}

function TrackingScene() {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const bars = [
    { label: "IN", pct: 24, color: "#8cc8ff" },
    { label: "OUT", pct: 38, color: "#b5e3ac" },
    { label: "CACHE", pct: 76, color: "#ff8557" },
  ];
  return (
    <div style={shell}>
      <div style={topRow}>
        <span>
          <Dot color="#8cc8ff" />
          ISSUE BOUNDARY
        </span>
        <span>DEV-42</span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 18 }}>
        <div
          style={{
            background: "#262320",
            borderRadius: 16,
            padding: 20,
            border: "1px solid #3c3731",
          }}
        >
          <div style={{ fontSize: 14, color: "#9e968a", ...mono }}>
            PRIVATE CHAT
          </div>
          <div style={{ fontSize: 22, fontWeight: 600, marginTop: 10 }}>
            Local drafting
          </div>
          <div style={{ fontSize: 15, color: "#cec6b8", marginTop: 8 }}>
            Linked only via mc: link
          </div>
        </div>
        <div
          style={{
            background: "#212a33",
            borderRadius: 16,
            padding: 20,
            border: "1px solid #38516b",
          }}
        >
          <div style={{ fontSize: 14, color: "#8cc8ff", ...mono }}>
            SHARED ISSUE
          </div>
          <div style={{ fontSize: 22, fontWeight: 600, marginTop: 10 }}>
            Explicit mc: post
          </div>
          <div style={{ fontSize: 15, color: "#c2d7ec", marginTop: 8 }}>
            Approval before mention
          </div>
        </div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {bars.map((b, i) => {
          const p = spring({
            frame: frame - i * 8,
            fps,
            config: { damping: 18 },
          });
          return (
            <div
              key={b.label}
              style={{ display: "flex", alignItems: "center", gap: 14 }}
            >
              <span
                style={{ width: 62, fontSize: 14, color: "#cec6b8", ...mono }}
              >
                {b.label}
              </span>
              <div
                style={{
                  flex: 1,
                  height: 10,
                  borderRadius: 99,
                  background: "#302c27",
                }}
              >
                <div
                  style={{
                    height: "100%",
                    width: `${Math.round(b.pct * p)}%`,
                    borderRadius: 99,
                    background: b.color,
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ResumeScene() {
  return <Steps />;
}
function HandoffScene() {
  return <Steps handoff />;
}
function Steps({ handoff = false }) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const pulse = spring({ frame: frame - 34, fps, config: { damping: 15 } });
  const steps = handoff
    ? [
        { label: "T3 selects recent messages", at: 4, color: "#8cc8ff" },
        { label: "Filter and preview locally", at: 26, color: "#ffd27d" },
        { label: "Share after ACP approval", at: 50, color: "#80e5d2" },
      ]
    : [
        { label: "Remote chat missing (404)", at: 4, color: "#cec6b8" },
        { label: "Open replacement chat", at: 26, color: "#d5b5ff" },
        { label: "Send recent turns once", at: 50, color: "#b5e3ac" },
      ];
  return (
    <div style={shell}>
      <div style={topRow}>
        <span>
          <Dot color="#d5b5ff" />
          {handoff ? "T3 HANDOFF" : "CHAT RECOVERY"}
        </span>
        <span>{handoff ? "INBOUND" : "ON BY DEFAULT"}</span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {steps.map((st) => {
          const op = interpolate(frame, [st.at, st.at + 12], [0.25, 1], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
          });
          return (
            <div
              key={st.label}
              style={{
                opacity: op,
                display: "flex",
                alignItems: "center",
                gap: 14,
                padding: "16px 20px",
                borderRadius: 14,
                background: "#262320",
                fontSize: 22,
                ...mono,
              }}
            >
              <span
                style={{
                  width: 12,
                  height: 12,
                  borderRadius: 99,
                  background: st.color,
                  flexShrink: 0,
                }}
              />
              <span>{st.label}</span>
            </div>
          );
        })}
      </div>
      <div
        style={{
          fontSize: 15,
          color: "#d5b5ff",
          opacity: pulse,
          ...mono,
        }}
      >
        {handoff
          ? "mc: handoff preview · review before sharing"
          : "Up to six exchanges · mc: forget to clear"}
      </div>
    </div>
  );
}

export const SCENES = {
  stream: StreamScene,
  context: ContextScene,
  diffs: DiffsScene,
  tracking: TrackingScene,
  resume: ResumeScene,
  handoff: HandoffScene,
};

export const SETTLED_FRAMES = {
  stream: 90,
  context: 75,
  diffs: 96,
  tracking: 65,
  resume: 75,
  handoff: 75,
};
