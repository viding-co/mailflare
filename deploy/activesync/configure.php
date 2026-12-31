<?php
// Sets our values in Z-Push's own config files, and fails the build when a setting no longer exists.
$settings = [
	'config.php' => [
		'IPC_PROVIDER' => "'IpcSharedMemoryProvider'",
		'BACKEND_PROVIDER' => "'BackendIMAP'",
		// Off: provisioning would let this server set phone policies and wipe the phone.
		'PROVISIONING' => 'false',
		// Cloudflare drops a request that stays silent for 100 seconds.
		'PING_HIGHER_BOUND_LIFETIME' => '90',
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
