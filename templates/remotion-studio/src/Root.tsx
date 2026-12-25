import React from "react";
import { Composition } from "remotion";
import { HookAd9x16, HookAdProps } from "./compositions/HookAd9x16";
import { FeatureSplit9x16, FeatureSplitProps } from "./compositions/FeatureSplit9x16";
import { StatProofCard9x16, StatProofCardProps } from "./compositions/StatProofCard9x16";

const defaultProps: HookAdProps = {
  headline: "STOP SCROLLING",
  subheadline: "Built with CoEdit Motion Studio",
  badgeText: "NEW DROP",
  ctaText: "WATCH NOW",
  bgColor: "#090D16",
  accentColor: "#38BDF8",
  captions: [
    { text: "Fast kinetic hook", startSec: 0.3, endSec: 2.0 },
    { text: "Safe-zone locked 9:16", startSec: 2.1, endSec: 4.5 },
  ],
};

const defaultSplitProps: FeatureSplitProps = {
  badgeText: "CHAPTERS",
  headline: "3 WAYS TO SHIP FASTER",
  bullets: [
    "Lock your hook in the first second",
    "Keep captions crisp inside safe zones",
    "Verify frame quality automatically",
  ],
  ctaText: "TRY COEDIT",
  bgColor: "#0B0E16",
  accentColor: "#F59E0B",
};

const defaultStatProps: StatProofCardProps = {
  badgeText: "RESULTS",
  metric: "10X",
  headline: "FASTER FIRST DRAFT",
  subheadline: "Built from ready-to-render studio presets",
  ctaText: "WATCH DEMO",
  bgColor: "#0A0E17",
  accentColor: "#F97316",
};

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="HookAd9x16"
        component={HookAd9x16}
        durationInFrames={150}
        fps={30}
        width={1080}
        height={1920}
        defaultProps={defaultProps}
      />
      <Composition
        id="FeatureSplit9x16"
        component={FeatureSplit9x16}
        durationInFrames={180}
        fps={30}
        width={1080}
        height={1920}
        defaultProps={defaultSplitProps}
      />
      <Composition
        id="StatProofCard9x16"
        component={StatProofCard9x16}
        durationInFrames={150}
        fps={30}
        width={1080}
        height={1920}
        defaultProps={defaultStatProps}
      />
    </>
  );
};
