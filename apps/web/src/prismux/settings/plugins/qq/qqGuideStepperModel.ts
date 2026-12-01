export type QqGuideStep = 1 | 2 | 3 | 4;
export type QqExpandableStep = 1 | 2 | 3;
export type QqManualStepOverride = QqExpandableStep | "collapsed" | null;

export interface QqVirtualScreenBounds {
  readonly fullWidth: number;
  readonly fullHeight: number;
  readonly cropLeft: number;
  readonly cropTop: number;
  readonly width: number;
  readonly height: number;
  readonly trimmed: boolean;
}

export function computeInitialModeConfirmed(input: {
  readonly licenseAccepted: boolean;
  readonly isInstanceRunning: boolean;
}): boolean {
  return input.licenseAccepted || input.isInstanceRunning;
}

export function computeActiveGuideStep(input: {
  readonly modeConfirmed: boolean;
  readonly licenseAccepted: boolean;
  readonly allActiveDepsReady: boolean;
}): QqGuideStep {
  if (!input.modeConfirmed) return 1;
  if (!input.licenseAccepted) return 2;
  if (!input.allActiveDepsReady) return 3;
  return 4;
}

export function resolveStepDrawerTarget(input: {
  readonly currentGuideStep: QqGuideStep;
  readonly manualOverride: QqManualStepOverride;
}): QqExpandableStep | null {
  if (input.manualOverride === "collapsed") return null;
  if (
    input.manualOverride === 1 ||
    input.manualOverride === 2 ||
    input.manualOverride === 3
  ) {
    return input.manualOverride;
  }
  return input.currentGuideStep === 4 ? null : input.currentGuideStep;
}

export function computeNextManualOverrideOnCardClick(input: {
  readonly clickedStep: QqGuideStep;
  readonly currentlyOpenStep: QqExpandableStep | null;
}): QqManualStepOverride {
  if (input.clickedStep === 4) {
    return "collapsed";
  }
  if (input.currentlyOpenStep === input.clickedStep) {
    return "collapsed";
  }
  return input.clickedStep;
}

export function getDefaultCardOriginPercent(step: QqExpandableStep): string {
  if (step === 1) return "12.5%";
  if (step === 2) return "37.5%";
  return "62.5%";
}

export function mapVirtualScreenClickToX11(input: {
  readonly clientX: number;
  readonly clientY: number;
  readonly rectLeft: number;
  readonly rectTop: number;
  readonly rectWidth: number;
  readonly rectHeight: number;
  readonly bounds?: QqVirtualScreenBounds | null;
}): { readonly x: number; readonly y: number; readonly pctX: number; readonly pctY: number } | null {
  if (
    !Number.isFinite(input.rectWidth) ||
    !Number.isFinite(input.rectHeight) ||
    input.rectWidth <= 0 ||
    input.rectHeight <= 0
  ) {
    return null;
  }
  const relX = Math.max(0, Math.min(1, (input.clientX - input.rectLeft) / input.rectWidth));
  const relY = Math.max(0, Math.min(1, (input.clientY - input.rectTop) / input.rectHeight));

  const fullW = input.bounds && input.bounds.fullWidth > 0 ? input.bounds.fullWidth : 1280;
  const fullH = input.bounds && input.bounds.fullHeight > 0 ? input.bounds.fullHeight : 800;
  const cropLeft = input.bounds ? input.bounds.cropLeft : 0;
  const cropTop = input.bounds ? input.bounds.cropTop : 0;
  const viewW = input.bounds && input.bounds.width > 0 ? input.bounds.width : fullW;
  const viewH = input.bounds && input.bounds.height > 0 ? input.bounds.height : fullH;

  const x = Math.max(0, Math.min(fullW - 1, Math.round(cropLeft + relX * viewW)));
  const y = Math.max(0, Math.min(fullH - 1, Math.round(cropTop + relY * viewH)));
  return {
    x,
    y,
    pctX: Number((relX * 100).toFixed(2)),
    pctY: Number((relY * 100).toFixed(2)),
  };
}
