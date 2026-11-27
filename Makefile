# atlas: build/test/deploy helpers. Builds run on the atlas CT (Go is installed
# there, not necessarily on your workstation).
HOST ?= root@atlas.local
SRC  ?= /root/build/atlas

.PHONY: build test vet deploy styles sync

sync:
	rsync -a --delete --exclude .git --exclude node_modules ./ $(HOST):$(SRC)/

build: sync
	ssh $(HOST) 'cd $(SRC) && GOTOOLCHAIN=auto go build ./...'

vet: sync
	ssh $(HOST) 'cd $(SRC) && GOTOOLCHAIN=auto go vet ./...'

test: sync
	ssh $(HOST) 'cd $(SRC) && GOTOOLCHAIN=auto go test ./... && cd geomath && GOTOOLCHAIN=auto go test ./...'

styles: sync
	ssh $(HOST) 'cd $(SRC) && node scripts/build-styles.cjs /root/build/webdeps/node_modules /opt/atlas/web/styles'

deploy:
	scripts/deploy.sh $(HOST)
