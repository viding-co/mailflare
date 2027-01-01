<?php
// Installs the account on an iPhone. Mailflare posts an address and app password to /pasang; after a test
// login it gets a link to a signed Apple profile, which the phone then opens.
const HOST = 'activesync.viding.co';
const DIR = '/dev/shm/profiles'; // memory, because a profile holds the app password
const LIFETIME = 600;
header('Cache-Control: no-store');

@mkdir(DIR, 0700);
foreach (glob(DIR . '/*') as $file) {
	if (@filemtime($file) < time() - LIFETIME) @unlink($file);
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
	$token = trim($_SERVER['PATH_INFO'] ?? '', '/');
	if (!preg_match('/^[0-9a-f]{32}$/', $token) || !is_file(DIR . "/$token")) {
		http_response_code(404);
		header('Content-Type: text/plain; charset=utf-8');
		exit("Tautan ini sudah kedaluwarsa. Buka lagi inbox.viding.co dan ketuk Pasang di iPhone.\n");
	}
	header('Content-Type: application/x-apple-aspen-config');
	header('Content-Disposition: attachment; filename="email-viding.mobileconfig"');
	readfile(DIR . "/$token");
	exit;
}

$email = strtolower(trim((string) ($_POST['email'] ?? '')));
$password = (string) ($_POST['password'] ?? '');
$allowed = array_filter(array_map('trim', explode(',', strtolower((string) getenv('ALLOWED_USERS')))));
if (!in_array($email, $allowed, true) || !preg_match('/^[0-9A-Za-z]{16}$/', $password)) {
	http_response_code(403);
	exit;
}
// The gateway answers PHP's AUTHENTICATE PLAIN with an error; this makes it use LOGIN.
$mail = @imap_open('{' . getenv('MAIL_HOST') . ':993/imap/ssl/norsh}', $email, $password, OP_HALFOPEN, 1, ['DISABLE_AUTHENTICATOR' => 'PLAIN']);
if (!$mail) {
	imap_errors();
	http_response_code(401);
	exit;
}
imap_close($mail);

// The same address always gets the same ids, so installing again replaces the account.
$uuid = function (string $part) use ($email) {
	$hex = md5("$part:$email");
	return strtoupper(implode('-', [substr($hex, 0, 8), substr($hex, 8, 4), '4' . substr($hex, 13, 3), 'a' . substr($hex, 17, 3), substr($hex, 20, 12)]));
};
$address = htmlspecialchars($email, ENT_XML1);
$host = HOST;
$profile = <<<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>PayloadType</key><string>Configuration</string>
	<key>PayloadVersion</key><integer>1</integer>
	<key>PayloadIdentifier</key><string>co.viding.email.$address</string>
	<key>PayloadUUID</key><string>{$uuid('profile')}</string>
	<key>PayloadDisplayName</key><string>Email Viding</string>
	<key>PayloadDescription</key><string>Memasang $address di aplikasi Mail.</string>
	<key>PayloadOrganization</key><string>Viding</string>
	<key>PayloadContent</key>
	<array>
		<dict>
			<key>PayloadType</key><string>com.apple.eas.account</string>
			<key>PayloadVersion</key><integer>1</integer>
			<key>PayloadIdentifier</key><string>co.viding.email.$address.account</string>
			<key>PayloadUUID</key><string>{$uuid('account')}</string>
			<key>PayloadDisplayName</key><string>Viding</string>
			<key>Host</key><string>$host</string>
			<key>SSL</key><true/>
			<key>EmailAddress</key><string>$address</string>
			<key>UserName</key><string>$address</string>
			<key>Password</key><string>$password</string>
			<key>MailNumberOfPastDaysToSync</key><integer>31</integer>
			<key>EnableMail</key><true/>
			<key>EnableContacts</key><false/>
			<key>EnableCalendars</key><false/>
			<key>EnableReminders</key><false/>
			<key>EnableNotes</key><false/>
		</dict>
	</array>
</dict>
</plist>

XML;

// /tls holds the certificate of HOST, so the phone shows "Verified" instead of "Unsigned". The phone needs the
// intermediate certificates too.
preg_match_all('/-----BEGIN CERTIFICATE-----.+?-----END CERTIFICATE-----\s*/s', (string) file_get_contents('/tls/certificate.crt'), $certificates);
$token = bin2hex(random_bytes(16));
$plain = DIR . "/$token.plain";
$chain = DIR . "/$token.chain";
file_put_contents($plain, $profile);
file_put_contents($chain, implode('', array_slice($certificates[0], 1)));
$signed = openssl_cms_sign($plain, DIR . "/$token", $certificates[0][0] ?? '', (string) file_get_contents('/tls/privatekey.key'), [], OPENSSL_CMS_BINARY, OPENSSL_ENCODING_DER, $chain);
unlink($plain);
unlink($chain);
if (!$signed) {
	@unlink(DIR . "/$token");
	error_log('profile not signed: ' . openssl_error_string());
	http_response_code(500);
	exit;
}
header('Content-Type: application/json');
echo json_encode(['url' => 'https://' . HOST . "/pasang/$token"], JSON_UNESCAPED_SLASHES);
