FROM php:8.3-apache-bookworm

# imap: Z-Push's mail backend. intl: dates. sysv*: devices waiting for mail share state through shared memory.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends libc-client-dev libicu-dev libkrb5-dev \
	&& docker-php-ext-configure imap --with-kerberos --with-imap-ssl \
	&& docker-php-ext-install -j"$(nproc)" imap intl sysvshm sysvsem \
	&& rm -rf /var/lib/apt/lists/*

ADD --checksum=sha256:0adfa46ea99ad13f11192688948471979c36254c447bded52ee048b35830c5c3 \
	https://github.com/Z-Hub/Z-Push/archive/refs/tags/2.8.0.tar.gz /tmp/z-push.tar.gz
COPY configure.php /tmp/configure.php
COPY allowed-users.php profile.php /srv/
COPY apache.conf /etc/apache2/sites-available/000-default.conf

RUN mkdir -p /srv/z-push /var/lib/z-push /var/log/z-push \
	&& tar xzf /tmp/z-push.tar.gz -C /srv/z-push --strip-components=2 Z-Push-2.8.0/src \
	&& php /tmp/configure.php \
	&& php -l /srv/z-push/config.php && php -l /srv/z-push/backend/imap/config.php && php -l /srv/z-push/backend/imap/imap.php && php -l /srv/z-push/lib/request/ping.php \
	&& chown www-data:www-data /var/lib/z-push /var/log/z-push \
	&& rm /tmp/z-push.tar.gz /tmp/configure.php

VOLUME ["/var/lib/z-push"]
