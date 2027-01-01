<?php
// Sets our values in Z-Push's own config files, and fails the build when a setting no longer exists.
$settings = [
	'config.php' => [
		'IPC_PROVIDER' => "'IpcSharedMemoryProvider'",
		'BACKEND_PROVIDER' => "'BackendIMAP'",
		// Off: provisioning would let this server set phone policies and wipe the phone.
		'PROVISIONING' => 'false',
		'SYNC_FILTERTIME_MAX' => 'SYNC_FILTERTYPE_1MONTH',
	],
	'backend/imap/config.php' => [
		'IMAP_SERVER' => "getenv('MAIL_HOST')",
		'IMAP_PORT' => '993',
		'IMAP_OPTIONS' => "'/ssl/norsh'",
		'IMAP_USE_IDLE' => 'true',
		// The gateway answers PHP's AUTHENTICATE PLAIN with an error; this makes it use LOGIN.
		'IMAP_DISABLE_AUTHENTICATOR' => "'PLAIN'",
		'IMAP_FOLDER_CONFIGURED' => 'true',
		'IMAP_FOLDER_SENT' => "'Sent'",
		'IMAP_FOLDER_DRAFT' => "'Drafts'",
		'IMAP_FOLDER_TRASH' => "'Trash'",
		'IMAP_FOLDER_SPAM' => "'Spam'",
		'IMAP_FOLDER_ARCHIVE' => "'Archive'",
		'IMAP_SMTP_METHOD' => "'smtp'",
	],
];
foreach ($settings as $file => $values) {
	$path = "/srv/z-push/$file";
	$text = file_get_contents($path);
	foreach ($values as $name => $value) {
		$text = preg_replace_callback("/^(?:\/\/ )?(\s*define\('$name',\s*).*?\);/m", fn ($m) => "$m[1]$value);", $text, -1, $count);
		if ($count !== 1) throw new Exception("$file: $name found $count times");
	}
	if ($file === 'backend/imap/config.php') {
		$smtp = "['host' => 'ssl://' . getenv('MAIL_HOST'), 'port' => 465, 'auth' => true, 'username' => 'imap_username', 'password' => 'imap_password']";
		$text = str_replace("\n\$imap_smtp_params = array();", "\n\$imap_smtp_params = $smtp;", $text, $count);
		if ($count !== 1) throw new Exception('imap_smtp_params not found');
	}
	file_put_contents($path, $text);
}

// Changes to Z-Push 2.8.0 itself. It leaves two kinds of deleted mail in place, which then comes back on the phone.
$patches = [
	'backend/imap/imap.php' => [
		// Deleting without going through Trash: MoveMessage wants a folder id, not a name.
		'$this->MoveMessage($folderid, $id, $this->create_name_folder(IMAP_FOLDER_TRASH), $contentparameters)'
			=> '$this->MoveMessage($folderid, $id, $this->GetWasteBasket(), $contentparameters)',
		// Deleting inside Trash: arrives as a move from Trash to Trash.
		'if ($imapid == $newfolderImapid) {'
			=> "if (\$imapid == \$newfolderImapid) {\n            if (\$imapid == IMAP_FOLDER_TRASH) return \$this->DeleteMessage(\$folderid, \$id, \$contentparameters);",
		// One mistyped password counted as three failures, and the gateway blocks an address after ten.
		'$this->mbox = @imap_open($this->server , $username, $password, OP_HALFOPEN, 0, $this->imapParams);'
			=> '$this->mbox = @imap_open($this->server , $username, $password, OP_HALFOPEN, 1, $this->imapParams);',
		// "Wrong password" makes an iPhone stop until someone opens its settings, so say that only when it is true.
		// While the gateway restarts, answer 503, which the phone retries.
		"\$username, \$this->server, imap_last_error()));\n            return false;"
			=> "\$username, \$this->server, imap_last_error()));\n            if (!str_contains(implode(' ', imap_errors() ?: []), 'AUTHENTICATIONFAILED')) throw new ServiceUnavailableException('The mail server is not available');\n            return false;",
	],
	'lib/request/ping.php' => [
		// Cloudflare drops a request that stays silent for 100 seconds. Refusing a longer wait makes an
		// iPhone stop listening for five minutes, so accept it and answer "nothing new" early.
		'$sc->CheckForChanges($sc->GetLifetime(), $interval, true)'
			=> '$sc->CheckForChanges(min(90, $sc->GetLifetime()), $interval, true)',
	],
];
foreach ($patches as $file => $changes) {
	$path = "/srv/z-push/$file";
	$text = file_get_contents($path);
	foreach ($changes as $from => $to) {
		$text = str_replace($from, $to, $text, $count);
		if ($count !== 1) throw new Exception("$file: patch matches $count times: $from");
	}
	file_put_contents($path, $text);
}
