import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";

export type FeatureSplitProps = {
  badgeText: string;
  headline: string;
  bullets: string[];
  ctaText: string;
  bgColor: string;
  accentColor: string;
};

export const FeatureSplit9x16: React.FC<FeatureSplitProps> = ({
  badgeText = "CHAPTERS",
  headline = "3 WAYS TO SHIP FASTER",
  bullets = [
    "Lock your hook in the first second",
    "Keep captions crisp inside safe zones",
    "Verify frame quality automatically",
  ],
  ctaText = "TRY COEDIT",
  bgColor = "#0B0E16",
  accentColor = "#F59E0B",
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const headSpring = spring({ frame, fps, config: { damping: 14, stiffness: 120 } });

  return (
    <AbsoluteFill
      style={{
        backgroundColor: bgColor,
        color: "#FAF7F2",
        fontFamily: "Inter, system-ui, sans-serif",
        padding: "140px 84px",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
      }}
    >
      <div>
        <div
          style={{
            display: "inline-block",
            padding: "12px 24px",
            borderRadius: 999,
            border: `2px solid ${accentColor}`,
            color: accentColor,
            fontSize: 26,
            fontWeight: 800,
            letterSpacing: "0.1em",
            marginBottom: 32,
          }}
        >
          {badgeText}
        </div>
        <div
          style={{
            fontSize: 78,
            fontWeight: 900,
            lineHeight: 1.06,
            transform: `translateY(${interpolate(headSpring, [0, 1], [30, 0])}px)`,
            opacity: headSpring,
          }}
        >
          {headline}
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 26 }}>
        {bullets.slice(0, 4).map((text, idx) => {
          const itemSpring = spring({
            frame: Math.max(0, frame - 14 - idx * 12),
            fps,
            config: { damping: 16, stiffness: 140 },
          });
          return (
            <div
              key={idx}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 24,
                padding: "28px 34px",
                borderRadius: 24,
                backgroundColor: "rgba(255,255,255,0.06)",
                border: "1px solid rgba(255,255,255,0.12)",
                opacity: itemSpring,
                transform: `translateX(${interpolate(itemSpring, [0, 1], [40, 0])}px)`,
              }}
            >
              <div
                style={{
                  width: 56,
                  height: 56,
                  borderRadius: 16,
                  backgroundColor: accentColor,
                  color: "#0B0E16",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: 30,
                  fontWeight: 900,
                  flexShrink: 0,
                }}
              >
                {idx + 1}
              </div>
              <div style={{ fontSize: 36, fontWeight: 600, lineHeight: 1.25 }}>{text}</div>
            </div>
          );
        })}
      </div>

      <div
        style={{
          alignSelf: "flex-start",
          padding: "20px 44px",
          borderRadius: 20,
          backgroundColor: accentColor,
          color: "#0B0E16",
          fontSize: 34,
          fontWeight: 900,
        }}
      >
        {ctaText}
      </div>
    </AbsoluteFill>
  );
};
