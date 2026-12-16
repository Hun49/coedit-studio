import React from "react";
import { Composition } from "remotion";
import { HookAd9x16, HookAdProps } from "./compositions/HookAd9x16";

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
    </>
  );
};
