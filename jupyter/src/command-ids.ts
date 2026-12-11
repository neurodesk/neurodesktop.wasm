/**
 * Zero-dependency command ID constants shared across JupyterLab extension modules.
 * Keeping these in a leaf module prevents static imports between plugins from
 * pulling lazy-loaded feature modules back into the eager startup chunk.
 */
export const CMD_OPEN_COHORT_WORKBENCH = "neurodesk:open-cohort-workbench";
export const CMD_OPEN_DICOM_BIDS = "neurodesk:open-dicom-bids";
export const CMD_OPEN_TOOL_FORMS = "neurodesk:open-tool-forms";
export const CMD_PIN_NOTEBOOK_CONTAINER = "neurodesk:pin-notebook-container";
export const CMD_OPEN_PIPELINE_BUILDER = "neurodesk:open-pipeline-builder";
export const CMD_OPEN_GUEST_PORT = "neurodesk:open-guest-port";
export const CMD_OPEN_QC_GALLERY = "neurodesk:open-qc-gallery";
export const CMD_OPEN_WEBAPPS_CATALOG = "neurodesk:open-webapps-catalog";
export const CMD_OPEN_IN_WEBAPP = "neurodesk:open-in-webapp";
export const CMD_OPEN_DISPLAY = "neurodesk:open-display";
export const CMD_OPEN_IN_GUI_APP = "neurodesk:open-in-gui-app";
export const CMD_COMPARE_IN_NIIVUE = "neurodesk:compare-in-niivue";
export const CMD_OPEN_IN_EEG = "neurodesk:open-in-eeg";
