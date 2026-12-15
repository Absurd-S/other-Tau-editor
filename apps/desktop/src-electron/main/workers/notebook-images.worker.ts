import { parentPort, workerData } from "node:worker_threads";
import { imageUrls } from "../modules/content-runtime/notebook-image-urls";

if (!parentPort) throw new Error("剪藏解析需要宿主线程");
parentPort.postMessage(imageUrls(workerData));
