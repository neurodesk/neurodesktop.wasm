import { LabIcon } from "@jupyterlab/ui-components";

const SVG_OPEN =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">';

function makeIcon(name: string, body: string): LabIcon {
  return new LabIcon({ name, svgstr: `${SVG_OPEN}${body}</svg>` });
}

export const BRAIN_ICON = makeIcon(
  "neurodesk:brain-icon",
  '<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/>' +
    '<path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/>' +
    '<path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4"/>' +
    '<path d="M12 18v-5"/>',
);

export const TUTORIALS_ICON = makeIcon(
  "neurodesk:tutorials-icon",
  '<path d="M2 4h6a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H2z"/>' +
    '<path d="M22 4h-6a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h7z"/>',
);

export const TOOL_FORMS_ICON = makeIcon(
  "neurodesk:tool-forms-icon",
  '<path d="M4 6h3M11 6h9"/><circle cx="9" cy="6" r="2"/>' +
    '<path d="M4 12h9M17 12h3"/><circle cx="15" cy="12" r="2"/>' +
    '<path d="M4 18h5M13 18h7"/><circle cx="11" cy="18" r="2"/>',
);

export const GIT_ICON = makeIcon(
  "neurodesk:git-icon",
  '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/>' +
    '<path d="M6 8.5v7M18 8.5c0 4.5-6 3.5-12 6"/>',
);

export const PIPELINE_ICON = makeIcon(
  "neurodesk:pipeline-icon",
  '<rect x="3" y="9" width="5" height="6" rx="1.2"/>' +
    '<rect x="16" y="4" width="5" height="6" rx="1.2"/>' +
    '<rect x="16" y="14" width="5" height="6" rx="1.2"/>' +
    '<path d="M8 12h4M12 7v10M12 7h4M12 17h4"/>',
);

export const DICOM_ICON = makeIcon(
  "neurodesk:dicom-icon",
  '<path d="M12 3 3 7.5 12 12l9-4.5L12 3Z"/>' +
    '<path d="M3 12l9 4.5 9-4.5"/>' +
    '<path d="M3 16.5 12 21l9-4.5"/>',
);

export const QC_GALLERY_ICON = makeIcon(
  "neurodesk:qc-gallery-icon",
  '<rect x="3" y="3" width="7.5" height="7.5" rx="1.5"/>' +
    '<rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5"/>' +
    '<rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5"/>' +
    '<path d="m14 17.5 2.2 2.2 4.3-4.7"/>',
);

export const WEBAPPS_ICON = makeIcon(
  "neurodesk:webapps",
  '<circle cx="12" cy="12" r="9"/>' +
    '<path d="M3.6 9h16.8M3.6 15h16.8"/>' +
    '<path d="M12 3a14.5 14.5 0 0 0 0 18M12 3a14.5 14.5 0 0 1 0 18"/>',
);

export const DISPLAY_ICON = makeIcon(
  "neurodesk:display-icon",
  '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
);

export const BIDS_ICON = makeIcon(
  "neurodesk:bids-icon",
  '<ellipse cx="12" cy="5" rx="8" ry="3"/>' +
    '<path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/>' +
    '<path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
);

export const TOOLS_ICON = makeIcon(
  "neurodesk:tools-icon",
  '<circle cx="12" cy="12" r="9"/><path d="M8 12h8M12 8v8"/>',
);

export const COHORT_ICON = makeIcon(
  "neurodesk:cohort-icon",
  '<path d="M3 3v18h18"/><path d="M7 15v-4M12 15V8M17 15v-6"/>',
);

export const EXPORT_ICON = makeIcon(
  "neurodesk:export-icon",
  '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>' +
    '<polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
);

export const SHARE_ICON = makeIcon(
  "neurodesk:share-icon",
  '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/>' +
    '<line x1="8.6" y1="13.5" x2="15.4" y2="17.5"/><line x1="15.4" y1="6.5" x2="8.6" y2="10.5"/>',
);
