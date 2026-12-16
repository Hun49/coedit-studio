import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";

export interface CaptionCue {
  text: string;
  startSec: number;
  endSec: number;
}

export interface HookAdProps {
  headline: string;
  subheadline: string;
  badgeText: string;
  ctaText: string;
  bgColor: string;
  accentColor: string;
  captions: CaptionCue[];
}

export const HookAd9x16: React.FC<HookAdProps> = ({
  headline,
  subheadline,
  badgeText,
  ctaText,
  bgColor,
  accentColor,
  captions,
}) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const sec = frame / fps;

  const pop = spring({ frame, fps, config: { damping: 14, stiffness: 160 } });
  const titleY = interpolate(pop, [0, 1], [60, 0]);
  const titleOpacity = interpolate(frame, [0, 10], [0, 1], { extrapolateRight: "clamp" });

  const activeCue = captions.find((c) => sec >= c.startSec && sec <= c.endSec);
  const ctaProgress = spring({
    frame: Math.max(0, frame - Math.floor(durationInFrames * 0.68)),
    fps,
    config: { damping: 15, stiffness: 140 },
  });

  return (
    <AbsoluteFill
      style={{
        backgroundColor: bgColor,
        justifyContent: "center",
        alignItems: "center",
        fontFamily: "Inter, Arial, sans-serif",
        padding: "260px 80px 480px 80px",
      }}
    >
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: `radial-gradient(circle at 50% 35%, ${accentColor}33 0%, transparent 65%)`,
        }}
      />

      {/* Top safe-zone centered badge */}
      <div
        style={{
          padding: "14px 32px",
          borderRadius: 999,
          backgroundColor: accentColor,
          color: "#090D16",
          fontWeight: 800,
          fontSize: 32,
          letterSpacing: 2,
          marginBottom: 44,
          transform: `scale(${pop})`,
        }}
      >
        {badgeText}
      </div>

      {/* Hero Headline */}
      <div
        style={{
          color: "#FFFFFF",
          fontSize: 96,
          fontWeight: 900,
          textAlign: "center",
          lineHeight: 1.05,
          opacity: titleOpacity,
          transform: `translateY(${titleY}px)`,
        }}
      >
        {headline}
      </div>

      {/* Subheadline */}
      <div
        style={{
          marginTop: 28,
          color: "#CBD5E1",
          fontSize: 42,
          fontWeight: 600,
          textAlign: "center",
          opacity: titleOpacity,
        }}
      >
        {subheadline}
      </div>

      {/* Active synced caption pill */}
      {activeCue ? (
        <div
          style={{
            marginTop: 72,
            padding: "22px 40px",
            borderRadius: 20,
            backgroundColor: "rgba(15, 23, 42, 0.88)",
            border: `2px solid ${accentColor}`,
            color: "#F8FAFC",
            fontSize: 48,
            fontWeight: 800,
            textAlign: "center",
          }}
        >
          {activeCue.text}
        </div>
      ) : null}

      {/* CTA Pill */}
      <div
        style={{
          marginTop: 64,
          padding: "24px 56px",
          borderRadius: 999,
          backgroundColor: "#FFFFFF",
          color: "#090D16",
          fontWeight: 900,
          fontSize: 40,
          opacity: ctaProgress,
          transform: `scale(${0.85 + ctaProgress * 0.15})`,
        }}
      >
        {ctaText}
      </div>
    </AbsoluteFill>
  );
};
