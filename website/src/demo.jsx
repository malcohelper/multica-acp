import React from "react";
import { createRoot } from "react-dom/client";
import { Player } from "@remotion/player";
import { useCurrentFrame, interpolate } from "remotion";
function Demo() {
  const frame = useCurrentFrame(),
    step = Math.floor(frame / 105);
  const [title, cmd, answer] = [
    ["Share one file", "mc: file src/total.ts", "Fix the sum. Return a diff."],
    ["Review the change", "mc: review", "− return a - b;"],
    ["Approve the edit", "mc: apply", "Applied src/total.ts"],
  ][step];
  const t = frame % 105;
  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        background: "#e7dfce",
        padding: "62px 70px",
        fontFamily: "Arial",
        color: "#26221e",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          fontSize: 46,
          fontWeight: 600,
          letterSpacing: -2,
        }}
      >
        {title}
        <span style={{ font: "26px monospace" }}>0{step + 1} / 03</span>
      </div>
      <div
        style={{
          background: "#252421",
          borderRadius: 22,
          padding: 44,
          marginTop: 40,
          font: "32px/1.65 monospace",
          color: "#fff6e5",
          height: 292,
        }}
      >
        <div>
          <span style={{ color: "#ff8557" }}>› </span>
          {cmd.slice(0, Math.min(cmd.length, Math.floor(t * 1.3) + 1))}▍
        </div>
        <div
          style={{
            opacity: interpolate(t, [21, 34], [0, 1], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
            }),
            color: step === 1 ? "#ffa287" : "#f3ecdd",
          }}
        >
          {answer}
          <br />
          <span style={{ color: "#b5e3ac" }}>
            {["✓ Sharing allowed", "+ return a + b;", "✓ Edit approved"][step]}
          </span>
        </div>
      </div>
    </div>
  );
}
createRoot(document.querySelector("#film")).render(
  // The composition is silent. Volume 0 keeps the player from opening an
  // AudioContext, which otherwise leaves Play stuck on the first frame
  // whenever the audio device fails to resume.
  <Player
    component={Demo}
    compositionWidth={960}
    compositionHeight={600}
    durationInFrames={315}
    fps={30}
    controls
    initialFrame={44}
    initialVolume={0}
    showVolumeControls={false}
    acknowledgeRemotionLicense
    style={{ width: "100%", height: "100%" }}
  />,
);
