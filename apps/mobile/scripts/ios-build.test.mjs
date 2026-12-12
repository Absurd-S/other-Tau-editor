import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { configureIOSProject, serializeProject } from "./ios-project.mjs";
import { selectProfiles, validateBundle } from "./ios-signing.mjs";
import { parseProfile } from "./ios-build-support.mjs";

function fixture() {
  const project = {
    archiveVersion: "1",
    objectVersion: "56",
    rootObject: "root",
    classes: {},
    objects: {
      root: {
        isa: "PBXProject",
        mainGroup: "main",
        productRefGroup: "products",
        targets: ["app"],
        knownRegions: ["en"],
        attributes: {},
      },
      main: { isa: "PBXGroup", children: ["products"], sourceTree: "<group>" },
      products: { isa: "PBXGroup", children: ["product"], sourceTree: "<group>" },
      product: { isa: "PBXFileReference", path: "Example.app", sourceTree: "BUILT_PRODUCTS_DIR" },
      app: {
        isa: "PBXNativeTarget",
        name: "Example",
        productType: "com.apple.product-type.application",
        productReference: "product",
        buildConfigurationList: "configurations",
        buildPhases: ["script"],
        dependencies: [],
      },
      script: {
        isa: "PBXShellScriptBuildPhase",
        shellScript: 'printf "保留 $CUSTOM_SETTING\\n"',
        files: [],
      },
      configurations: {
        isa: "XCConfigurationList",
        buildConfigurations: ["debug", "release"],
        defaultConfigurationName: "release",
      },
      debug: {
        isa: "XCBuildConfiguration",
        name: "debug",
        buildSettings: { CUSTOM_SETTING: "existing debug" },
      },
      release: {
        isa: "XCBuildConfiguration",
        name: "release",
        buildSettings: { CUSTOM_SETTING: "existing release" },
      },
    },
  };
  const options = {
    config: {
      identifier: "org.example.app",
      version: "3.2.1",
      bundle: { iOS: { developmentTeam: "TEAM", bundleVersion: "42" } },
    },
    extensions: [
      {
        name: "Share",
        suffix: ".share",
        directory: "share",
        entitlements: "Share.entitlements",
        minimumOS: "14.0",
        sources: ["Main.swift", "Support.swift"],
        resources: [{ name: "Localizable.strings", locales: ["en", "zh-Hans"] }],
      },
      {
        name: "Widgets",
        suffix: ".widgets",
        directory: "widgets",
        entitlements: "Widgets.entitlements",
        minimumOS: "16.0",
        sources: ["Widgets.swift"],
        resources: [],
      },
    ],
    signing: "distribution",
    profiles: {
      "org.example.app": "app-profile",
      "org.example.app.share": "share-profile",
      "org.example.app.widgets": "widgets-profile",
    },
  };
  return { project, options };
}

test("重复准备工程不重复嵌入扩展，并保留主应用的已有构建步骤与设置", () => {
  const { project, options } = fixture();
  const originalScript = structuredClone(project.objects.script);
  configureIOSProject(project, options);
  const prepared = structuredClone(project);
  configureIOSProject(project, options);
  assert.deepEqual(project, prepared);
  assert.deepEqual(project.objects.script, originalScript);
  assert.equal(project.objects.release.buildSettings.CUSTOM_SETTING, "existing release");
  const app = project.objects.app;
  for (const extension of options.extensions) {
    const [targetId, target] = Object.entries(project.objects).find(
      ([, object]) => object.isa === "PBXNativeTarget" && object.name === extension.name
    );
    assert.ok(project.objects.root.targets.includes(targetId));
    assert.ok(app.dependencies.some(id => project.objects[id].target === targetId));
    for (const configurationId of project.objects[target.buildConfigurationList]
      .buildConfigurations) {
      const settings = project.objects[configurationId].buildSettings;
      for (const filename of [settings.INFOPLIST_FILE, settings.CODE_SIGN_ENTITLEMENTS]) {
        assert.ok(
          path.resolve("/generated/apple", filename).startsWith("/generated/apple/"),
          "版本工具只能改写生成工程中的文件，不能修改源码模板"
        );
      }
    }
    const embedded = app.buildPhases.flatMap(id =>
      project.objects[id].isa === "PBXCopyFilesBuildPhase" ? project.objects[id].files : []
    );
    assert.ok(embedded.some(id => project.objects[id].fileRef === target.productReference));
    const sources = target.buildPhases
      .flatMap(id =>
        project.objects[id].isa === "PBXSourcesBuildPhase" ? project.objects[id].files : []
      )
      .map(id => project.objects[project.objects[id].fileRef].path);
    assert.deepEqual(
      sources,
      extension.sources.map(file => `../../${extension.directory}/${file}`)
    );
    for (const resource of extension.resources) {
      const variant = Object.values(project.objects).find(
        object => object.isa === "PBXVariantGroup" && object.name === resource.name
      );
      assert.deepEqual(
        variant.children.map(id => project.objects[id].name),
        resource.locales
      );
      assert.ok(
        target.buildPhases.some(id =>
          project.objects[id].files.some(
            file => project.objects[project.objects[file].fileRef]?.name === resource.name
          )
        )
      );
    }
  }
});

test("开发签名覆盖所有打包目标，恢复正式签名后与原工程一致", () => {
  const { project, options } = fixture();
  project.objects.release.buildSettings["CODE_SIGN_IDENTITY[sdk=iphoneos*]"] = "outdated identity";
  project.objects.release.buildSettings["PROVISIONING_PROFILE_SPECIFIER[sdk=iphoneos*]"] =
    "outdated profile";
  configureIOSProject(project, options);
  const distribution = structuredClone(project);
  configureIOSProject(project, { ...options, signing: "development" });
  for (const targetId of project.objects.root.targets) {
    const target = project.objects[targetId];
    for (const id of project.objects[target.buildConfigurationList].buildConfigurations) {
      const settings = project.objects[id].buildSettings;
      assert.equal(settings.CODE_SIGN_STYLE, "Automatic");
      assert.equal(settings.PROVISIONING_PROFILE_SPECIFIER, "");
      assert.equal(settings["CODE_SIGN_IDENTITY[sdk=iphoneos*]"], undefined);
      assert.equal(settings["PROVISIONING_PROFILE_SPECIFIER[sdk=iphoneos*]"], undefined);
      assert.equal(settings.CURRENT_PROJECT_VERSION, options.config.bundle.iOS.bundleVersion);
      assert.equal(settings.MARKETING_VERSION, options.config.version);
    }
  }
  configureIOSProject(project, options);
  assert.deepEqual(project, distribution);
});

test(
  "工程序列化经系统 plist 解析后保留路径、构建变量和转义字符",
  { skip: process.platform !== "darwin" && "需要 macOS plutil" },
  () => {
    const { project, options } = fixture();
    configureIOSProject(project, options);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tau-ios-project-test-"));
    try {
      const file = path.join(directory, "project.pbxproj");
      fs.writeFileSync(file, serializeProject(project));
      assert.deepEqual(
        JSON.parse(
          execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" })
        ),
        project
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
);

function signingFixture() {
  const profile = {
    name: "Example Store",
    uuid: "profile-id",
    teams: ["TEAM"],
    expires: "2030-01-01T00:00:00Z",
    certificates: ["certificate"],
    devices: [],
    allDevices: false,
    entitlements: {
      "application-identifier": "PREFIX.org.example.app",
      "com.apple.developer.team-identifier": "TEAM",
      "com.apple.security.application-groups": ["group.org.example"],
      "get-task-allow": false,
    },
  };
  const options = {
    profiles: [profile],
    identities: ["certificate"],
    applications: [{ bundleId: "org.example.app", profile: profile.name }],
    team: "TEAM",
    appGroups: ["group.org.example"],
    signing: "distribution",
    now: new Date("2026-01-01T00:00:00Z"),
  };
  return { profile, options };
}

test(
  "描述文件解析保留字符串、日期和企业分发布尔值",
  { skip: process.platform !== "darwin" && "需要 macOS plutil" },
  () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Name</key><string>Example Profile</string><key>UUID</key><string>profile-id</string>
  <key>TeamIdentifier</key><array><string>TEAM</string></array>
  <key>ExpirationDate</key><date>2030-01-01T00:00:00Z</date>
  <key>Entitlements</key><dict><key>get-task-allow</key><false/></dict>
  <key>DeveloperCertificates</key><array><data>YWJj</data></array>
  <key>ProvisionsAllDevices</key><true/>
</dict></plist>`;
    const profile = parseProfile(xml);
    assert.equal(profile.name, "Example Profile");
    assert.equal(profile.uuid, "profile-id");
    assert.equal(new Date(profile.expires).toISOString(), "2030-01-01T00:00:00.000Z");
    assert.equal(profile.allDevices, true);
    assert.equal(profile.entitlements["get-task-allow"], false);
    assert.deepEqual(profile.devices, []);
    assert.deepEqual(profile.certificates, ["A9993E364706816ABA3E25717850C26C9CD0D89D"]);
  }
);

test("签名预检拒绝权限、身份、有效期或分发类型不匹配的描述文件", () => {
  const { profile, options } = signingFixture();
  assert.deepEqual(selectProfiles(options), { "org.example.app": profile.uuid });
  const changes = [
    p => {
      p.entitlements["com.apple.security.application-groups"] = [];
    },
    p => {
      p.entitlements["application-identifier"] = "PREFIX.org.example.other";
    },
    p => {
      p.entitlements["com.apple.developer.team-identifier"] = "OTHER";
    },
    p => {
      p.expires = "2025-12-31T23:59:59Z";
    },
    p => {
      p.expires = "invalid";
    },
    p => {
      p.devices = ["device"];
    },
    p => {
      p.entitlements["get-task-allow"] = true;
    },
    p => {
      p.certificates = ["missing-private-key"];
    },
  ];
  for (const change of changes) {
    const changed = structuredClone(profile);
    change(changed);
    assert.throws(() => selectProfiles({ ...options, profiles: [changed] }));
  }
});

test("开发安装必须为每个目标选择包含当前设备的描述文件", () => {
  const { profile, options } = signingFixture();
  profile.entitlements["get-task-allow"] = true;
  profile.devices = ["device"];
  const development = { ...options, signing: "development", device: "device" };
  assert.deepEqual(selectProfiles(development), { "org.example.app": profile.uuid });
  assert.throws(() => selectProfiles({ ...development, device: "another-device" }));
  assert.throws(() =>
    selectProfiles({
      ...development,
      applications: [...options.applications, { bundleId: "org.example.app.extension" }],
    })
  );
});

test("产物校验同时核对实际签名权限、扩展入口和主应用版本", () => {
  const { profile, options } = signingFixture();
  const bundle = {
    profile,
    signing: options.signing,
    now: options.now,
    entitlements: structuredClone(profile.entitlements),
    info: {
      CFBundleIdentifier: "org.example.app",
      CFBundleShortVersionString: "3.2.1",
      CFBundleVersion: "42",
      NSExtension: { NSExtensionPointIdentifier: "com.apple.share-services" },
    },
    expected: {
      bundleId: "org.example.app",
      version: "3.2.1",
      build: "42",
      team: options.team,
      appGroups: options.appGroups,
      extensionPoint: "com.apple.share-services",
    },
  };
  assert.doesNotThrow(() => validateBundle(bundle));
  assert.throws(() =>
    validateBundle({
      ...bundle,
      entitlements: { ...bundle.entitlements, "com.apple.security.application-groups": [] },
    })
  );
  assert.throws(() =>
    validateBundle({ ...bundle, info: { ...bundle.info, CFBundleVersion: "41" } })
  );
  assert.throws(() => validateBundle({ ...bundle, info: { ...bundle.info, NSExtension: {} } }));
});
