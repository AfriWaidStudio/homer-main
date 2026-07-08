const HEALTH_ORDER = ["passing", "warning", "critical"];
const HEALTH_STYLES = {
  passing: "is-success",
  warning: "is-warning",
  critical: "is-danger",
  unknown: "is-info",
};

const DEFAULT_MAPPING = {
  name: "${service.Name}",
  subtitle: "${service.Tags}",
  url: "${service.Meta['url']}",
  logo: "${service.Meta['logo']}",
  icon: "${service.Meta['icon']}",
};

function trimTrailingSlash(value) {
  return value ? value.replace(/\/+$/, "") : "";
}

function serviceName(service) {
  return service.Service || service.ServiceName || service.Name || service.ID;
}

function serviceAddress(entry) {
  const service = entry.Service || {};
  return (
    service.Address ||
    service.ServiceAddress ||
    entry.Node?.Address ||
    entry.Node?.Node ||
    ""
  );
}

function withAliases(entry, health) {
  const service = { ...(entry.Service || {}) };
  service.Name = serviceName(service);
  service.Tags = service.Tags || [];
  service.Meta = service.Meta || {};

  return {
    ...entry,
    service,
    health: {
      Status: health,
      status: health,
    },
  };
}

function statusForChecks(checks = []) {
  if (!checks.length) {
    return "unknown";
  }

  for (let i = HEALTH_ORDER.length - 1; i >= 0; i -= 1) {
    if (checks.some((check) => check.Status === HEALTH_ORDER[i])) {
      return HEALTH_ORDER[i];
    }
  }

  return "unknown";
}

function lookupPath(context, expression) {
  const path = expression.replace(/\[['"]([^'"]+)['"]\]/g, ".$1").split(".");
  let value = context;

  for (const key of path) {
    if (value === undefined || value === null) {
      return "";
    }
    value = value[key];
  }

  if (Array.isArray(value)) {
    return value.join(", ");
  }

  return value ?? "";
}

function template(value, context) {
  if (typeof value !== "string") {
    return value;
  }

  return value.replace(/\$\{([^}]+)\}/g, (_, expression) =>
    String(lookupPath(context, expression.trim())),
  );
}

function metadataMatches(meta = {}, expected = {}) {
  return Object.entries(expected).every(([key, value]) => meta[key] === value);
}

function tagsMatch(tags = [], expected = []) {
  return expected.every((tag) => tags.includes(tag));
}

function nameMatches(name, pattern) {
  if (!pattern) {
    return true;
  }

  try {
    return new RegExp(pattern).test(name);
  } catch {
    return name === pattern;
  }
}

function passesFilters(entry, filters = []) {
  if (!filters.length) {
    return true;
  }

  const service = entry.Service || {};
  const name = serviceName(service);

  return filters.every((filter) => {
    if (filter.service_name && !nameMatches(name, filter.service_name)) {
      return false;
    }

    if (filter.tags && !tagsMatch(service.Tags || [], filter.tags)) {
      return false;
    }

    if (filter.metadata && !metadataMatches(service.Meta || {}, filter.metadata)) {
      return false;
    }

    return true;
  });
}

function defaultUrl(entry) {
  const service = entry.Service || {};
  const meta = service.Meta || {};
  if (meta.url || meta.homer_url) {
    return meta.url || meta.homer_url;
  }

  const address = serviceAddress(entry);
  if (!address || !service.Port) {
    return "";
  }

  const scheme = meta.scheme || "http";
  return `${scheme}://${address}:${service.Port}`;
}

function mapEntry(entry, mapping = {}) {
  const health = statusForChecks(entry.Checks);
  const context = withAliases(entry, health);
  const service = context.service;
  const resolved = {};

  for (const [key, value] of Object.entries({
    ...DEFAULT_MAPPING,
    ...mapping,
  })) {
    resolved[key] = template(value, context);
  }

  const item = {
    ...resolved,
    name: resolved.name || resolved.title || service.Name,
    subtitle:
      resolved.subtitle ||
      resolved.tagline ||
      service.Meta.description ||
      service.Tags.join(", "),
    url: resolved.url || defaultUrl(entry),
    target: resolved.target || service.Meta.target || "_blank",
    tag: resolved.tag || health,
    tagstyle: resolved.tagstyle || HEALTH_STYLES[health],
    class: ["consul-service", `consul-health-${health}`, resolved.class]
      .filter(Boolean)
      .join(" "),
    keywords: [
      resolved.keywords,
      service.Name,
      service.ID,
      service.Tags.join(" "),
      Object.values(service.Meta).join(" "),
      health,
    ]
      .filter(Boolean)
      .join(" "),
    consul: {
      health,
      service,
      checks: entry.Checks || [],
    },
  };

  delete item.title;
  delete item.tagline;

  return item;
}

function cacheKey(config) {
  return `homer-consul-catalog:${config.url || ""}`;
}

function readCache(config, allowExpired = false) {
  try {
    const cached = JSON.parse(localStorage.getItem(cacheKey(config)));
    if (
      cached &&
      Array.isArray(cached.items) &&
      (allowExpired || cached.expires > Date.now())
    ) {
      return cached.items;
    }
  } catch {
    return null;
  }

  return null;
}

function writeCache(config, items) {
  try {
    const ttl = config.cache_ttl ?? config.refresh_interval ?? 30000;
    localStorage.setItem(
      cacheKey(config),
      JSON.stringify({
        expires: Date.now() + ttl,
        items,
      }),
    );
  } catch {
    // Cache is best-effort only.
  }
}

async function fetchJson(url, config) {
  const headers = {
    Accept: "application/json",
    ...(config.headers || {}),
  };

  if (config.token || config.acl_token) {
    headers["X-Consul-Token"] = config.token || config.acl_token;
  }

  const response = await fetch(url, {
    headers,
    credentials: config.useCredentials ? "include" : "same-origin",
  });

  if (!response.ok) {
    throw Error(`${response.status} ${response.statusText}`);
  }

  return response.json();
}

export async function discoverConsulServices(config = {}) {
  if (!config.enabled || !config.url) {
    return [];
  }

  const cached = readCache(config);
  if (cached) {
    return cached;
  }

  try {
    const baseUrl = trimTrailingSlash(config.url);
    const services = await fetchJson(`${baseUrl}/v1/catalog/services`, config);
    const serviceNames = Object.keys(services || {});
    const entries = (
      await Promise.all(
        serviceNames.map((name) =>
          fetchJson(
            `${baseUrl}/v1/health/service/${encodeURIComponent(name)}`,
            config,
          ).catch(() => []),
        ),
      )
    ).flat();

    const items = entries
      .filter((entry) => passesFilters(entry, config.filters || []))
      .filter((entry) => {
        const health = statusForChecks(entry.Checks);
        return !(config.hide_healthy && health === "passing");
      })
      .map((entry) => mapEntry(entry, config.mapping || {}));

    writeCache(config, items);
    return items;
  } catch (error) {
    console.warn("Unable to discover Consul services", error);
    return readCache(config, true) || [];
  }
}

export function consulGroup(config = {}, items = []) {
  return {
    name: config.group || config.group_name || "Consul Catalog",
    icon: config.group_icon || "fas fa-network-wired",
    items,
  };
}
