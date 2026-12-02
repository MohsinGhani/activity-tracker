import { auth } from "./firebase.js";
import { firebaseConfig, IS_DEV_BUILD, s3Config } from "./config.js";

// Uploads { thumb, std, full } WebP blobs to S3 through the main process and
// returns the fields saved on the Firestore screenshot record.
export async function uploadScreenshot(versions) {
  const user = auth.currentUser;
  if (!user) throw new Error("Upload failed: not signed in");
  // The Dev build can't use the S3 bucket (its sign-in belongs to production):
  // the picture is kept on the Dev screenshot record itself, smaller.
  if (IS_DEV_BUILD) return inlineScreenshot(versions);

  const idToken = await user.getIdToken();
  const files = await Promise.all(
    Object.entries(versions).map(async ([version, blob]) => ({
      version,
      bytes: new Uint8Array(await blob.arrayBuffer()),
    })),
  );

  const { s3Path } = await window.tracker.uploadScreenshot({
    ...s3Config,
    projectId: firebaseConfig.projectId,
    idToken,
    files,
  });
  return { storage: "s3", s3Path };
}

const dataUrl = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

// Dev build only: { imageUrl, thumbnail } as data URLs, kept well under
// Firestore's 1 MB a record (the 720px version, or the thumbnail if bigger).
async function inlineScreenshot({ thumb, std }) {
  const thumbnail = await dataUrl(thumb);
  const standard = await dataUrl(std);
  return { imageUrl: standard.length + thumbnail.length < 900_000 ? standard : thumbnail, thumbnail };
}
