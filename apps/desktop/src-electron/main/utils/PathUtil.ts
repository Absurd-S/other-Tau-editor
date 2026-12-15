import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const APP_DIR = ".editor";

class PathUtil {
  static getHomeDir(): string {
    if (process.env.TAU_HOME_DIR) {
      if (!isAbsolute(process.env.TAU_HOME_DIR)) throw new Error("TAU_HOME_DIR 必须是绝对路径");
      return process.env.TAU_HOME_DIR;
    }
    return process.env.HOME || homedir();
  }

  static getAppDir() {
    return join(this.getHomeDir(), APP_DIR);
  }
}

export default PathUtil;
