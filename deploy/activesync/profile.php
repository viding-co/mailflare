<?php
// /pasang/<name>: an Apple profile that adds the Exchange account; the phone only asks for the app password.
$name = strtolower(trim($_SERVER['PATH_INFO'] ?? '', '/'));
$allowed = array_map('trim', explode(',', strtolower((string) getenv('ALLOWED_USERS'))));
$email = current(array_filter($allowed, fn ($address) => $name !== '' && strstr($address, '@', true) === $name));
if (!$email) {
	http_response_code(404);
	exit;
}
// The same address always gets the same ids, so installing again replaces the account.
$uuid = function (string $part) use ($email) {
	$hex = md5("$part:$email");
	return strtoupper(implode('-', [substr($hex, 0, 8), substr($hex, 8, 4), '4' . substr($hex, 13, 3), 'a' . substr($hex, 17, 3), substr($hex, 20, 12)]));
};
$address = htmlspecialchars($email, ENT_XML1);
header('Content-Type: application/x-apple-aspen-config');
header('Content-Disposition: attachment; filename="email-viding.mobileconfig"');
header('Cache-Control: no-store');
echo <<<XML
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
			<key>Host</key><string>activesync.viding.co</string>
			<key>SSL</key><true/>
			<key>EmailAddress</key><string>$address</string>
			<key>UserName</key><string>$address</string>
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
