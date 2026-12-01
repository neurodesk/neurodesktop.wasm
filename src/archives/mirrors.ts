export const archiveHosts = {
  Nectar: "https://object-store.rc.nectar.org.au/v1/AUTH_dead991e1fa847e3afcca2d3a7041f5d/neurodesk/",
  S3: "https://neurocontainers.s3.us-east-2.amazonaws.com/",
};
export type Mirror = keyof typeof archiveHosts | "Indexed";
