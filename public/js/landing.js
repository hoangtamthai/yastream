// Install
function setInstallUrl(url) {
  const webLink = `https://web.stremio.com/#/addons?addon=${encodeURIComponent(url)}`;
  const stremioAppLink = url
    .replace("https://", "stremio://")
    .replace("http://", "stremio://");
  // Set up install links
  document.getElementById("installApp").href = stremioAppLink;
  document.getElementById("installWeb").href = webLink;
  document.getElementById("manifestUrl").textContent = url;
}

// Copy URL function
// oxlint-disable-next-line no-unused-vars
function copyUrl() {
  const manifestUrl = document.getElementById("manifestUrl").textContent;
  navigator.clipboard
    .writeText(manifestUrl)
    .then(() => {
      const btn = document.querySelector(".copy-btn");
      const originalText = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => {
        btn.textContent = originalText;
      }, 2000);
    })
    .catch(() => {
      // Fallback for older browsers
      const textArea = document.createElement("textarea");
      textArea.value = manifestUrl;
      document.body.appendChild(textArea);
      textArea.select();
      document.execCommand("copy");
      document.body.removeChild(textArea);

      const btn = document.querySelector(".copy-btn");
      const originalText = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => {
        btn.textContent = originalText;
      }, 2000);
    });
}

// Hide show sensitive data
const form = document.getElementById("configureForm");
document.querySelectorAll(".hide-show-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const name = btn.getAttribute("name");
    if (!name) return;
    const input = form.querySelector('input[id="' + name + '"]');
    if (!input) return;
    const isShown = input.type === "text";
    if (isShown) {
      input.type = "password";
      btn.textContent = "Hide";
    } else {
      input.type = "text";
      btn.textContent = "Show";
    }
  });
});

// Changelog
const modal = document.getElementById("changelogModal");
const versionBtn = document.getElementById("versionTag");
const closeBtn = document.querySelector(".close-modal");

// Open modal on click
versionBtn.onclick = function () {
  modal.style.display = "block";
};

// Close modal when clicking (X)
closeBtn.onclick = function () {
  modal.style.display = "none";
};

// Close modal when clicking anywhere outside the box
window.onclick = function (event) {
  if (event.target == modal) {
    modal.style.display = "none";
  }
};

// Catalog selection
function newTomSelect(selector) {
  return new TomSelect(selector, {
    plugins: {
      remove_button: {
        title: "Remove this catalog",
      },
    },
    hideSelected: true,
  });
}
const kisskhSelect = newTomSelect("#kisskh-catalog");
const onetouchtvSelect = newTomSelect("#onetouchtv-catalog");
const asiantvSelect = newTomSelect("#asiantv-catalog");
const kissbaeSelect = newTomSelect("#kissbae-catalog");
const anikotoSelect = newTomSelect("#anikoto-catalog");
// const mkvdramaSelect = newTomSelect("#mkvdrama-catalog");

function getTomSelect(catalog) {
  switch (catalog) {
    case "kisskh":
      return kisskhSelect;
    case "onetouchtv":
      return onetouchtvSelect;
    case "asiantv":
      return asiantvSelect;
    case "kissbae":
      return kissbaeSelect;
    case "anikoto":
      return anikotoSelect;
    // case "mkvdrama":
    //   return mkvdramaSelect;
    default:
      return null;
  }
}
const catalogs = [
  "kisskh",
  "onetouchtv",
  "asiantv",
  "kissbae",
  "anikoto",
  //"mkvdrama",
];
function updateCatalogs() {
  catalogs.forEach((catalog) => {
    const catalogs = document.getElementById(`${catalog}-catalog`);
    const providerCatalog = document.getElementById(`catalog.${catalog}`);
    const tomSelect = getTomSelect(catalog);
    if (providerCatalog.checked === true) {
      catalogs.nextSibling.style.display = "block";
    } else {
      catalogs.nextSibling.style.display = "none";
      tomSelect.clear();
    }
  });
}

const hiddenCatalogs = [
  "kisskh.series.Search",
  "kisskh.movie.Search",
  "onetouchtv.series.Search",
  "asiantv.series.Search",
  "asiantv.movie.Search",
  "kissbae.series.Search",
  "kissbae.movie.Search",
  "anikoto.series.Search",
  "anikoto.movie.Search",
  // "mkvdrama.series.Search",
  "idrama.series.iDrama",
  "idrama.series.Search",
];
const defaultConfig = JSON.parse(
  document.getElementById("defaultConfig").textContent,
);
const configKeys = Object.keys(defaultConfig);

function encodeBase64Config(obj) {
  const json = JSON.stringify(obj);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeBase64Config(str) {
  const raw = str.includes("%") ? decodeURIComponent(str) : str;
  let base64 = raw.replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4) {
    base64 += "=";
  }
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const json = new TextDecoder().decode(bytes);
  return JSON.parse(json);
}

function validatePosterUrlTemplate(template) {
  const trimmed = template.trim();
  if (!trimmed) return "";
  const sample = trimmed.replace(
    /\{(id|imdbId|tmdbId|type|tmdbType|prefix)\}/g,
    "test",
  );
  try {
    const parsed = new URL(sample);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "Poster URL must start with http:// or https://";
    }
    if (parsed.username || parsed.password) {
      return "Poster URL must not contain embedded credentials";
    }
    if (!parsed.hostname.includes(".")) {
      return "Poster URL must use a valid public domain";
    }
    return "";
  } catch {
    return "Enter a valid Poster URL template";
  }
}

function updateCustomPoster() {
  const customRadio = document.getElementById("custom");
  const container = document.getElementById("customPosterContainer");
  const posterUrlInput = document.getElementById("posterUrl");
  const errorEl = document.getElementById("posterUrlError");
  if (!customRadio || !container) return;

  if (customRadio.checked) {
    container.style.display = "block";
    if (posterUrlInput && errorEl) {
      const error = validatePosterUrlTemplate(posterUrlInput.value);
      if (error) {
        errorEl.textContent = error;
        errorEl.style.display = "block";
      } else {
        errorEl.textContent = "";
        errorEl.style.display = "none";
      }
    }
  } else {
    container.style.display = "none";
    if (errorEl) {
      errorEl.textContent = "";
      errorEl.style.display = "none";
    }
  }
}

// Configure
document
  .getElementById("configureForm")
  .addEventListener("change", function (e) {
    e.preventDefault();
    updateManifestUrl();
  });

const posterUrlInputEl = document.getElementById("posterUrl");
if (posterUrlInputEl) {
  posterUrlInputEl.addEventListener("input", () => {
    updateManifestUrl();
  });
}

function updateManifestUrl() {
  const config = {
    catalogs: [],
    catalog: [],
    stream: [],
  };

  updateCatalogs();
  updateCustomPoster();
  let selectedCatalogs = [];
  catalogs.forEach((catalog) => {
    const tomSelect = getTomSelect(catalog);
    selectedCatalogs = selectedCatalogs.concat(tomSelect.getValue());
  });
  config.catalogs = Array.from(selectedCatalogs);
  console.log("Selected catalogs:", config.catalogs);
  // Merge hidden search catalogs
  if (selectedCatalogs.length > 0) {
    config.catalogs = Array.from(
      new Set([...config.catalogs, ...hiddenCatalogs]),
    );
  }
  console.log("Final catalogs list:", config.catalogs);
  const checkedBoxes = form.querySelectorAll('input[type="checkbox"]');
  checkedBoxes.forEach((box) => {
    if (!box.id.includes(".")) {
      // for nsfw, info
      config[box.id] = box.checked;
    } else if (box.checked == true) {
      // for catalog and stream provider
      const [type, source] = box.id.split(".");
      if (config[type]) {
        config[type].push(source);
      }
    }
  });
  const radios = form.querySelectorAll('input[type="radio"]');
  radios.forEach((radio) => {
    if (radio.name == "poster" && radio.checked == true) {
      config[radio.name] = radio.id;
    }
  });
  const texts = form.querySelectorAll('input[type="text"]');
  texts.forEach((text) => {
    const id = text.id;
    if (configKeys.includes(id)) config[id] = text.value;
  });
  const passwords = form.querySelectorAll('input[type="password"]');
  passwords.forEach((password) => {
    config[password.id] = password.value;
  });
  if (config.poster === "custom") {
    config.posterUrl = (config.posterUrl || "").trim();
  } else {
    config.posterUrl = "";
  }

  console.log("config:", config);
  const configBase64 = encodeBase64Config(config);
  const manifestUrl =
    window.location.origin + "/" + configBase64 + "/manifest.json";
  setInstallUrl(manifestUrl);
}

// Update config redirect from stremio (/config64/configure)
document.addEventListener("DOMContentLoaded", () => {
  setInstallUrl(window.location.origin + "/manifest.json");
  const path = window.location.pathname;
  const match = path.match(/\/(.+)\/configure/);
  const hasConfig = match && match[1];
  const config = hasConfig ? decodeBase64Config(match[1]) : defaultConfig;
  console.log("config:", config);
  try {
    Object.keys(config).forEach((key) => {
      const values = config[key];
      switch (key) {
        // radio type
        case "poster": {
          const poster = config[key];
          const posterRadio = document.getElementById(poster);
          if (posterRadio) {
            posterRadio.checked = true;
          }
          break;
        }
        // checked type
        case "nsfw":
        case "info":
        case "meta":
          const checkInput = document.getElementById(key);
          checkInput.checked = config[key];
          break;
        // multi select
        case "catalogs":
          catalogs.forEach((catalog) => {
            const tomSelect = getTomSelect(catalog);
            const catalogValues = values.filter((value) =>
              value.startsWith(catalog),
            );
            tomSelect.setValue(catalogValues);
          });
          break;
        // multi check
        case "catalog":
        case "stream":
          values.forEach((value) => {
            // Reconstruct the ID (e.g., "catalog.idrama")
            const inputId = `${key}.${value}`;
            const input = document.getElementById(inputId);
            if (input) {
              input.checked = true;
            }
          });
          break;
        // text/password type
        case "posterUrl":
        case "tbKey":
        case "mfpUrl":
        case "mfpPass": {
          const textInput = document.getElementById(key);
          if (textInput) {
            textInput.value = config[key] || "";
          }
          break;
        }
        default:
          break;
      }
    });

    // After applying saved config, update the install links
    updateManifestUrl();
  } catch (error) {
    console.error("Failed to decode configuration:", error);
  }
});
