function validateProfile(
  profile,
  { bundleId, team, appGroups, signing, device, now = new Date() }
) {
  const errors = [];
  if (
    !profile.teams.includes(team) ||
    profile.entitlements["com.apple.developer.team-identifier"] !== team
  )
    errors.push("开发团队不匹配");
  const appId = profile.entitlements["application-identifier"];
  if (typeof appId !== "string" || !appId.endsWith(`.${bundleId}`)) errors.push("应用标识不匹配");
  if (!Number.isFinite(new Date(profile.expires).getTime()) || new Date(profile.expires) <= now)
    errors.push("描述文件已过期或有效期无效");
  const allowedGroups = profile.entitlements["com.apple.security.application-groups"] ?? [];
  if (!appGroups.every(group => allowedGroups.includes(group)))
    errors.push(`缺少 App Group：${appGroups.join(", ")}`);
  if (signing === "distribution") {
    if (
      profile.entitlements["get-task-allow"] !== false ||
      profile.devices.length ||
      profile.allDevices
    )
      errors.push("需要 App Store Connect 分发描述文件");
  } else {
    if (profile.entitlements["get-task-allow"] !== true) errors.push("需要开发描述文件");
    if (device && !profile.devices.includes(device)) errors.push("描述文件未包含当前设备");
  }
  return errors;
}

export function selectProfiles({
  profiles,
  identities,
  applications,
  team,
  appGroups,
  signing,
  device,
  now,
}) {
  const selected = {};
  const errors = [];
  for (const application of applications) {
    const candidates = profiles.filter(profile =>
      signing === "distribution"
        ? profile.name === application.profile || profile.uuid === application.profile
        : profile.entitlements["application-identifier"]?.endsWith(`.${application.bundleId}`)
    );
    const examined = candidates.map(profile => ({
      profile,
      errors: [
        ...validateProfile(profile, {
          bundleId: application.bundleId,
          team,
          appGroups,
          signing,
          device,
          now,
        }),
        ...(profile.certificates.some(certificate => identities.includes(certificate))
          ? []
          : ["本机钥匙串缺少匹配证书及私钥"]),
      ],
    }));
    const valid = examined
      .filter(item => !item.errors.length)
      .sort((a, b) => new Date(b.profile.expires) - new Date(a.profile.expires));
    if (valid.length) selected[application.bundleId] = valid[0].profile.uuid;
    else
      errors.push(
        `${application.bundleId}：${examined.length ? [...new Set(examined.flatMap(item => item.errors))].join("；") : `未安装${signing === "distribution" ? `描述文件「${application.profile}」` : "匹配的开发描述文件"}`}`
      );
  }
  if (errors.length)
    throw new Error(
      `iOS 签名预检失败：\n${errors.map(error => `- ${error}`).join("\n")}\n请在 Apple Developer 配置主应用和两个扩展的 App Group，重新生成并安装对应描述文件后重试。`
    );
  return selected;
}

export function validateBundle({ info, entitlements, profile, expected, signing, device, now }) {
  const errors = validateProfile(profile, { ...expected, signing, device, now });
  if (info.CFBundleIdentifier !== expected.bundleId) errors.push("包内应用标识不匹配");
  if (
    info.CFBundleShortVersionString !== expected.version ||
    info.CFBundleVersion !== expected.build
  )
    errors.push("包内版本与主应用配置不一致");
  if (
    expected.extensionPoint &&
    info.NSExtension?.NSExtensionPointIdentifier !== expected.extensionPoint
  )
    errors.push("扩展入口类型不匹配");
  if (
    entitlements["application-identifier"] !== profile.entitlements["application-identifier"] ||
    entitlements["com.apple.developer.team-identifier"] !== expected.team
  )
    errors.push("实际签名与描述文件不匹配");
  if (
    !expected.appGroups.every(group =>
      entitlements["com.apple.security.application-groups"]?.includes(group)
    )
  )
    errors.push("实际签名缺少 App Group");
  if (entitlements["get-task-allow"] !== profile.entitlements["get-task-allow"])
    errors.push("实际签名的调试权限不匹配");
  if (errors.length) throw new Error(`${expected.bundleId} 产物校验失败：${errors.join("；")}`);
}
