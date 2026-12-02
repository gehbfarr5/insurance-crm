// Run only on the user's Mac via osascript. Data arrives on stdin, never as executable script.
ObjC.import('Foundation');

function openFolder(app, accountName, folderName) {
  const accounts = app.accounts.whose({name: accountName})();
  if (accounts.length !== 1) throw Error('未能唯一定位配置的 iCloud 账户');
  const account = accounts[0];
  let folder;
  if (folderName === null) {
    folder = account.defaultFolder();
  } else {
    const folders = account.folders.whose({name: folderName})();
    if (folders.length !== 1) throw Error('未能唯一定位配置的 iCloud 文件夹');
    folder = folders[0];
  }
  return {folder, scope: {account_id: account.id(), folder_id: folder.id(), folder: folder.name()}};
}

function run() {
  const bytes = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const data = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(bytes, $.NSUTF8StringEncoding)));
  const app = Application('com.apple.Notes');
  const {folder, scope} = openFolder(app, data.account, data.folder);
  if (data.action === 'probe') return JSON.stringify(scope);
  if (data.account_id !== scope.account_id || data.folder_id !== scope.folder_id) {
    return JSON.stringify({conflict: '原 iCloud 账户或工作文件夹已变化'});
  }
  if (data.action === 'make') {
    const note = app.make({new: 'note', at: folder, withProperties: {body: data.html}});
    return JSON.stringify({id: note.id()});
  }
  const matches = folder.notes.whose({id: data.id})();
  if (!matches.length) {
    // A move between active folders is not a deletion. Query only the bound ID, never others' content.
    const elsewhere = app.notes.whose({id: data.id})();
    if (!elsewhere.length) return JSON.stringify({absent: true});
    if (elsewhere.length !== 1) throw Error('原笔记编号在其他位置未能唯一匹配');
    return JSON.stringify({outside_folder: elsewhere[0].container().id()});
  }
  if (matches.length !== 1) throw Error('原笔记编号未能唯一匹配');
  const note = matches[0];
  if (note.id() !== data.id || note.container().id() !== scope.folder_id) {
    return JSON.stringify({conflict: '笔记已移动'});
  }
  if (note.passwordProtected() || note.shared()) {
    return JSON.stringify({conflict: '原笔记已锁定或共享，请先在备忘录核对'});
  }
  if (data.action === 'inspect') {
    return JSON.stringify({title: note.name(), plaintext: note.plaintext(), html: note.body()});
  }
  if (note.attachments.length > 0 || note.body() !== data.original_html) {
    return JSON.stringify({conflict: '原笔记含附件或正文已变化，需重新读取'});
  }
  if (data.action === 'set') note.body = data.html;
  else if (data.action === 'remove') app.delete(note);
  else throw Error('未知原生操作');
  return JSON.stringify({dispatched: true});
}
