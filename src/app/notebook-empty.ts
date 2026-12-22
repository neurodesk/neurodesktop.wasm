/** Minimal empty Jupyter notebook (nbformat 4.5) used when creating a new .ipynb file. */
export const EMPTY_NOTEBOOK = JSON.stringify({
  cells: [{ cell_type: "code", source: [], metadata: {}, outputs: [], execution_count: null }],
  metadata: { kernelspec: { display_name: "Python 3", language: "python", name: "python3" } },
  nbformat: 4,
  nbformat_minor: 5,
}, null, 1) + "\n";
