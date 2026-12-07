FROM nginx:1.27-alpine
COPY default.conf.template /etc/nginx/templates/default.conf.template
COPY . /usr/share/nginx/html
# The nginx template is needed in the build context (above) but must not be served as a page.
RUN rm -f /usr/share/nginx/html/default.conf.template
EXPOSE 10000
