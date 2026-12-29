// Local stand-in for `@hatch/space-sdk/pdf`: shows the PDF in an <object>,
// which is enough for the e2e checks (the real viewer is the platform's).
import type { ReactElement } from "react";

export type PdfViewerLabels = {
  loading: string;
  loadError: string;
  pageError: string;
  previousPage: string;
  nextPage: string;
  pageIndicator: (page: number, total: number) => string;
  navigationAriaLabel: string;
  pageAriaLabel: (page: number, total: number) => string;
};

export function PdfViewer(props: { src: string; ariaLabel?: string; labels?: PdfViewerLabels }): ReactElement {
  return (
    <object data={props.src} type="application/pdf" aria-label={props.ariaLabel} style={{ width: "100%", minHeight: 480 }}>
      {props.labels?.loadError ?? ""}
    </object>
  );
}
