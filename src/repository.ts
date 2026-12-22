export const repository = "neurodesk.ardc.edu.au";
export const mountPath = `/cvmfs/${repository}`;

export const mirrors = [
  `https://s1brisbane-cvmfs.openhtc.io/cvmfs/${repository}`,
  `https://s1perth-cvmfs.openhtc.io/cvmfs/${repository}`,
  `https://s1fnal-cvmfs.openhtc.io/cvmfs/${repository}`,
  `https://s1bnl-cvmfs.openhtc.io/cvmfs/${repository}`,
  `https://s1nikhef-cvmfs.openhtc.io/cvmfs/${repository}`,
  `https://s1ral-cvmfs.openhtc.io/cvmfs/${repository}`,
];

// The Neurodesktop repository's public trust anchor.
// https://github.com/neurodesk/neurodesktop/blob/main/config/cvmfs/neurodesk.ardc.edu.au.pub
export const masterKey = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwUPEmxDp217SAtZxaBep
Bi2TQcLoh5AJ//HSIz68ypjOGFjwExGlHb95Frhu1SpcH5OASbV+jJ60oEBLi3sD
qA6rGYt9kVi90lWvEjQnhBkPb0uWcp1gNqQAUocybCzHvoiG3fUzAe259CrK09qR
pX8sZhgK3eHlfx4ycyMiIQeg66AHlgVCJ2fKa6fl1vnh6adJEPULmn6vZnevvUke
I6U1VcYTKm5dPMrOlY/fGimKlyWvivzVv1laa5TAR2Dt4CfdQncOz+rkXmWjLjkD
87WMiTgtKybsmMLb2yCGSgLSArlSWhbMA0MaZSzAwE9PJKCCMvTANo5644zc8jBe
NQIDAQAB
-----END PUBLIC KEY-----`;

export const niftyReg = "niftyreg_arm64_2.1.2_20261003";
