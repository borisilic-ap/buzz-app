//! Files a plugin granted file writes changes, with the user's own access.
//! Nothing here follows a link: a symlink or Windows reparse point at the
//! path, or at any folder above it, is refused, so a link someone planted
//! can't send a write elsewhere. Every write goes to a new temp file beside
//! its target, which then replaces or joins it whole.
use super::{bounded, locate, READS};
use crate::managed::is_link;
use crate::{with_manager, PluginManager};
use buzzodz_plugins::HostGrants;
use std::io::Write as _;
use std::path::{Component, Path, PathBuf};

/// The largest file a plugin writes or copies, as for reads.
const MAX_BYTES: u64 = super::MAX_READ_BYTES;

/// Whether `grants` let a plugin write files: `host.files`, which also reads
/// them. The one place the permission is decided.
pub(crate) fn writes_granted(grants: &HostGrants) -> bool {
    grants.files
}

async fn granted(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
) -> Result<(), String> {
    let grants = with_manager(manager, move |manager| manager.host_grants(&id, &revision)).await?;
    if writes_granted(&grants) {
        Ok(())
    } else {
        Err("Files are not declared".into())
    }
}

/// `path`, absolute or `~/…`, with no `..`.
fn writable(path: &str) -> Result<PathBuf, String> {
    let full = locate(path, None)?;
    if full.components().any(|part| part == Component::ParentDir) {
        return Err(format!("Cannot write {path}"));
    }
    Ok(full)
}

/// Refuses `path` when it, or a folder above it, is a link. Parts that don't
/// exist yet are fine.
fn refuse_links(path: &Path) -> Result<(), String> {
    let mut at = PathBuf::new();
    for part in path.components() {
        at.push(part);
        if matches!(part, Component::Prefix(_) | Component::RootDir) {
            continue;
        }
        match at.symlink_metadata() {
            Ok(metadata) if is_link(&metadata) => {
                return Err(format!("{} is a link", at.display()));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

/// Makes `path`'s folder, refusing links before and after.
fn folder_for(path: &Path) -> Result<&Path, String> {
    let parent = path.parent().ok_or("No folder")?;
    refuse_links(path)?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    refuse_links(path)?;
    Ok(parent)
}

/// A new temp file beside `path` holding `bytes`, with `modified` if given.
fn temp_beside(
    path: &Path,
    bytes: &[u8],
    modified: Option<std::time::SystemTime>,
) -> Result<PathBuf, String> {
    let parent = folder_for(path)?;
    let name = path.file_name().ok_or("No file name")?.to_string_lossy();
    let temp = parent.join(format!(".{name}.{}.tmp", uuid::Uuid::new_v4().simple()));
    let written = (|| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        file.write_all(bytes)?;
        if let Some(modified) = modified {
            file.set_times(std::fs::FileTimes::new().set_modified(modified))?;
        }
        file.sync_all()
    })();
    if let Err(error) = written {
        let _ = std::fs::remove_file(&temp);
        return Err(error.to_string());
    }
    Ok(temp)
}

/// Replaces `path` with `temp`, or with `no_clobber` adds it only when
/// nothing is at `path`, returning whether it did.
fn publish(temp: &Path, path: &Path, no_clobber: bool) -> Result<bool, String> {
    refuse_links(path)?;
    let result = if no_clobber {
        match std::fs::hard_link(temp, path) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
            Err(error) => Err(error.to_string()),
        }
    } else {
        std::fs::rename(temp, path)
            .map(|()| true)
            .map_err(|error| error.to_string())
    };
    let _ = std::fs::remove_file(temp);
    result
}

/// Whether something that isn't a regular file is at `path`.
fn not_a_file(path: &Path) -> bool {
    path.symlink_metadata()
        .is_ok_and(|metadata| is_link(&metadata) || !metadata.is_file())
}

fn write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() as u64 > MAX_BYTES {
        return Err("The file is too large".into());
    }
    if not_a_file(path) {
        return Err(format!("{} is not a file", path.display()));
    }
    let temp = temp_beside(path, bytes, None)?;
    publish(&temp, path, false).map(drop)
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CopyOptions {
    #[serde(default)]
    keep_mtime: bool,
    #[serde(default)]
    no_clobber: bool,
    #[serde(default)]
    ensure_trailing_newline: bool,
}

fn copy_file(from: &Path, to: &Path, options: &CopyOptions) -> Result<bool, String> {
    refuse_links(from)?;
    let metadata = from
        .symlink_metadata()
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => format!("{}: No such file", from.display()),
            _ => error.to_string(),
        })?;
    if !metadata.is_file() {
        return Err(format!("{} is not a file", from.display()));
    }
    if metadata.len() > MAX_BYTES {
        return Err("The file is too large".into());
    }
    if not_a_file(to) {
        return Err(format!("{} is not a file", to.display()));
    }
    if options.no_clobber && to.symlink_metadata().is_ok() {
        return Ok(false);
    }
    let mut bytes = std::fs::read(from).map_err(|error| error.to_string())?;
    if options.ensure_trailing_newline && bytes.last().is_some_and(|byte| *byte != b'\n') {
        bytes.push(b'\n');
    }
    let modified = options
        .keep_mtime
        .then(|| metadata.modified())
        .transpose()
        .map_err(|error| error.to_string())?;
    let temp = temp_beside(to, &bytes, modified)?;
    publish(&temp, to, options.no_clobber)
}

/// Removes the regular file at `path`; nothing there is not an error.
fn remove(path: &Path) -> Result<(), String> {
    refuse_links(path)?;
    match path.symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
        Ok(metadata) if metadata.is_file() => {
            std::fs::remove_file(path).map_err(|error| error.to_string())
        }
        Ok(_) => Err(format!("{} is not a file", path.display())),
    }
}

/// Whether `folder` is one only the user can open, as `private_folder::make`
/// leaves it.
fn is_private(folder: &Path) -> Result<bool, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let metadata = folder
            .symlink_metadata()
            .map_err(|error| error.to_string())?;
        Ok(metadata.is_dir() && metadata.permissions().mode() & 0o077 == 0)
    }
    #[cfg(windows)]
    {
        crate::private_folder::is_private(folder)
    }
}

/// Deletes `path`, a link itself or a folder and everything in it, when it is
/// one of the private folders directly in `data` or inside one.
fn delete_private(data: &Path, path: &Path) -> Result<(), String> {
    let outside = || format!("{} is not in a private folder", path.display());
    let rest = path.strip_prefix(data).map_err(|_| outside())?;
    let Some(Component::Normal(name)) = rest.components().next() else {
        return Err(outside());
    };
    let folder = data.join(name);
    refuse_links(path.parent().ok_or_else(outside)?)?;
    // The private folder itself must be real: a link there, even a dangling
    // one, is refused rather than followed or ignored.
    match folder.symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.to_string()),
        Ok(metadata) if is_link(&metadata) || !metadata.is_dir() => return Err(outside()),
        Ok(_) => {}
    }
    if !is_private(&folder)? {
        return Err(outside());
    }
    match path.symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
        // Never into a link: it goes, and what it names stays.
        Ok(metadata) if is_link(&metadata) || !metadata.is_dir() => remove_entry(path, &metadata),
        Ok(_) => std::fs::remove_dir_all(path).map_err(|error| error.to_string()),
    }
}

fn remove_entry(path: &Path, metadata: &std::fs::Metadata) -> Result<(), String> {
    // A Windows directory link or junction is removed as a folder.
    #[cfg(windows)]
    let folder = {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
        metadata.file_attributes() & FILE_ATTRIBUTE_DIRECTORY != 0
    };
    #[cfg(unix)]
    let folder = {
        let _ = metadata;
        false
    };
    let result = if folder {
        std::fs::remove_dir(path)
    } else {
        std::fs::remove_file(path)
    };
    result.map_err(|error| error.to_string())
}

/// Makes `path` a link to the folder or file `target`, unless something is
/// already there. On Windows, where file links need Developer Mode, only a
/// folder can be linked, with a junction.
fn link(target: &Path, path: &Path) -> Result<(), String> {
    folder_for(path)?;
    if path.symlink_metadata().is_ok() {
        return Err(format!("{} is already there", path.display()));
    }
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(target, path);
    #[cfg(windows)]
    let made = if target.is_dir() {
        junction::create(target, path)
    } else {
        return Err("Windows links only folders".into());
    };
    made.map_err(|error| error.to_string())
}

/// What the link at `path` names, or `None` when it isn't a link.
fn read_link(path: &Path) -> Result<Option<String>, String> {
    let Ok(metadata) = path.symlink_metadata() else {
        return Ok(None);
    };
    if !is_link(&metadata) {
        return Ok(None);
    }
    #[cfg(unix)]
    let target = std::fs::read_link(path);
    // A Developer Mode symlink is a reparse point too, but not a junction.
    #[cfg(windows)]
    let target = junction::get_target(path).or_else(|_| std::fs::read_link(path));
    let target = target.map_err(|error| error.to_string())?;
    target
        .into_os_string()
        .into_string()
        .map(Some)
        .map_err(|_| "The link is not a UTF-8 path".into())
}

/// The names directly in the folder `dir`, which must not be a link.
fn entries(dir: &Path) -> Result<Vec<String>, String> {
    refuse_links(dir)?;
    let mut names = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(|error| error.to_string())? {
        let name = entry.map_err(|error| error.to_string())?.file_name();
        names.push(name.into_string().map_err(|_| "A name is not UTF-8")?);
    }
    names.sort();
    Ok(names)
}

/// Writes `bytes` to `path`, replacing it whole, for a plugin granted file
/// writes.
#[tauri::command]
pub(crate) async fn plugin_host_write_file(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    granted(manager, id, revision).await?;
    let file = writable(&path)?;
    bounded(&READS, move || write_file(&file, &bytes)).await
}

/// Copies `from` to `to`, for a plugin granted file writes; `false` when
/// `noClobber` found a file there.
#[tauri::command]
pub(crate) async fn plugin_host_copy_file(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    from: String,
    to: String,
    options: Option<CopyOptions>,
) -> Result<bool, String> {
    granted(manager, id, revision).await?;
    let (from, to) = (writable(&from)?, writable(&to)?);
    let options = options.unwrap_or_default();
    bounded(&READS, move || copy_file(&from, &to, &options)).await
}

/// Removes a file, for a plugin granted file writes.
#[tauri::command]
pub(crate) async fn plugin_host_remove_file(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
) -> Result<(), String> {
    granted(manager, id, revision).await?;
    let file = writable(&path)?;
    bounded(&READS, move || remove(&file)).await
}

/// Deletes anything inside Buzz's private folders, or one whole, for a
/// plugin granted file writes.
#[tauri::command]
pub(crate) async fn plugin_host_delete_private(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
) -> Result<(), String> {
    granted(manager, id, revision).await?;
    let target = writable(&path)?;
    let data = crate::managed::root("")?;
    bounded(&READS, move || delete_private(&data, &target)).await
}

/// Links `path` to `target`, for a plugin granted file writes.
#[tauri::command]
pub(crate) async fn plugin_host_link(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    target: String,
    path: String,
) -> Result<(), String> {
    granted(manager, id, revision).await?;
    let (target, path) = (writable(&target)?, writable(&path)?);
    bounded(&READS, move || link(&target, &path)).await
}

/// What the link at `path` names, for a plugin that reads files.
#[tauri::command]
pub(crate) async fn plugin_host_read_link(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
) -> Result<Option<String>, String> {
    super::granted(manager, id, revision).await?;
    let file = locate(&path, None)?;
    bounded(&READS, move || read_link(&file)).await
}

/// The names directly in a folder, for a plugin that reads files.
#[tauri::command]
pub(crate) async fn plugin_host_list_entries(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    dir: String,
) -> Result<Vec<String>, String> {
    super::granted(manager, id, revision).await?;
    let folder = locate(&dir, None)?;
    bounded(&READS, move || entries(&folder)).await
}

#[cfg(test)]
#[path = "writes_tests.rs"]
mod tests;
