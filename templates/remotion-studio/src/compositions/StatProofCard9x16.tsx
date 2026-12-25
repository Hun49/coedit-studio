import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";

export type StatProofCardProps = {
  badgeText: string;
  metric: string;
  headline: string;
  subheadline: string;
  ctaText: string;
  bgColor: string;
  accentColor: string;
};

export const StatProofCard9x16: React.FC<StatProofCardProps> = ({
  badgeText = "RESULTS",
  metric = "10X",
  headline = "FASTER FIRST DRAFT",
  subheadline = "Built from ready-to-render studio presets",
  ctaText = "WATCH DEMO",
  bgColor = "#0A0E17",
  accentColor = "#F97316",
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const pop = spring({ frame, fps, config: { damping: 12, stiffness: 110 } });

  return (
    <AbsoluteFill
      style={{
        backgroundColor: bgColor,
        color: "#FFFFFF",
        fontFamily: "Inter, system-ui, sans-serif",
        padding: "160px 92px",
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        alignItems: "flex-start",
        gap: 36,
      }}
    >
      <div
        style={{
          padding: "12px 26px",
          borderRadius: 999,
          border: `2px solid ${accentColor}`,
          color: accentColor,
          fontSize: 26,
          fontWeight: 800,
          letterSpacing: "0.1em",
        }}
      >
        {badgeText}
      </div>
      <div
        style={{
          fontSize: 210,
          fontWeight: 900,
          lineHeight: 0.92,
          color: accentColor,
          transform: `scale(${interpolate(pop, [0, 1], [0.8, 1])})`,
          opacity: pop,
        }}
      >
        {metric}
      </div>
      <div style={{ fontSize: 78, fontWeight: 900, lineHeight: 1.05 }}>{headline}</div>
      <div style={{ fontSize: 38, color: "#A1A1AA", lineHeight: 1.35 }}>{subheadline}</div>
      <div
        style={{
          marginTop: 28,
          padding: "20px 44px",
          borderRadius: 20,
          backgroundColor: accentColor,
          color: "#0A0E17",
          fontSize: 34,
          fontWeight: 900,
        }}
      >
        {ctaText}
      </div>
    </AbsoluteFill>
  );
};
